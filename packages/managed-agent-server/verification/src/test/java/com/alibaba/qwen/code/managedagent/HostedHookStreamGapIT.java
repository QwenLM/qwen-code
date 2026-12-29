package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.HostedStreamGapSupport.Observer;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.evidenceEvents;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.quote;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;

// FG13e (issue #14449): the Hosted Hook stream-gap gate. One tool call is
// parked inside a PreToolUse command Hook while both clients read the Session
// stream, both are cut mid-call, and each resumed client must continue the
// same ledger exactly once. The public route resumes with Last-Event-ID, the
// WebShell route with afterSequence; a cursor that is ignored replays and
// reddens the union, it does not time out.
@EnabledOnOs(OS.LINUX)
class HostedHookStreamGapIT {
    private static final String PROFILE = "hosted-workspace-files/1";
    private static final String TOKEN = "hook-stream-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    private static final String PROOF = "FG13E_TOOL_PROOF";
    // The Hook is released by the test only after both clients are cut, so
    // the deny cannot land before the cut the way a fixed sleep could.
    private static final String HOOK_HOLD_MS = "0";
    private final ObjectMapper json = new ObjectMapper();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure =
            new AtomicReference<>();
    private final HostedStreamGapSupport driver = new HostedStreamGapSupport(
            "fg13e", "HOSTED_HOOK_STREAM_GAP_EVIDENCE", tenant, json,
            modelRequests, modelFailure);
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private Path cli;
    private Path workspace;
    private Path evidence;
    private Path hookRoot;
    private String node;
    private String hookDigest;
    private int port;
    private int brokerPort;
    private int boots;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private Process harness;

    @BeforeEach
    void boot() throws Exception {
        assertThat(System.getProperty("mysql.url"))
                .as("FG13e requires a disposable MySQL")
                .startsWith("jdbc:mysql:");
        node = System.getProperty("node.executable");
        assertThat(node).isNotBlank();
        cli = Path.of(System.getProperty("qwen.cli.entry",
                "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).isRegularFile();
        temporary = temporary.toRealPath();
        workspace = Files.createDirectories(
                temporary.resolve("workspace/child"));
        Files.setLastModifiedTime(workspace.getParent(),
                FileTime.fromMillis(1));
        Files.createDirectory(temporary.resolve("decoy"));
        Files.createDirectory(temporary.resolve("broker"),
                PosixFilePermissions.asFileAttribute(
                        PosixFilePermissions.fromString("rwx------")));
        Files.writeString(workspace.resolve("proof.txt"), PROOF);
        evidence = temporary.resolve("processes.jsonl");
        String delegated = System.getenv("QWEN_MANAGED_HOOK_CGROUP_ROOT");
        assertThat(delegated)
                .as("Run Maven inside a delegated Linux cgroup v2 subtree")
                .isNotBlank();
        hookRoot = Files.createDirectory(
                Path.of(delegated).resolve("hook-stream-" + UUID.randomUUID()));
        Path program = temporary.resolve("hook-stream-process.mjs");
        try (var resource = getClass().getResourceAsStream(
                "/hosted-hook-fault-process.mjs")) {
            assertThat(resource).isNotNull();
            Files.copy(resource, program);
        }
        hookDigest = DigestUtils.sha256Hex("hook:"
                + Files.readString(program));
        Map<String, Object> hook = new java.util.LinkedHashMap<>();
        hook.put("hookId", "pre");
        hook.put("eventName", "PreToolUse");
        hook.put("sequential", false);
        hook.put("failClosed", true);
        hook.put("async", false);
        hook.put("config", Map.of("type", "command", "command",
                quote(node) + " " + quote(program.toString()) + " hook "
                        + quote(evidence.toString()) + " "
                        + quote(HOOK_HOLD_MS) + " " + quote("hook-release"),
                // The release runs only after both readers stop, a path the
                // awaits above budget past 60 s; a shorter timeout would
                // fail-closed before the release and read as a lost deny.
                "timeout", 240000));
        hook.put("onceKey", null);
        json.writeValue(temporary.resolve("hooks.json").toFile(),
                Map.of("version", 1, "catalogs", List.of(Map.of("tenantId",
                        tenant, "workspaceId", "workspace", "catalogId",
                        "fg13e-hooks", "catalogRevision", 1,
                        "definitionDigest", catalogDigest(), "hooks",
                        List.of(hook)))));
        Path worker = temporary.resolve("worker.mjs");
        Files.writeString(worker, "process.env.QWEN_MANAGED_HOOK_CONFIG="
                + json.writeValueAsString(
                        temporary.resolve("hooks.json").toString())
                + "; process.env.QWEN_MANAGED_HOOK_CGROUP_ROOT="
                + json.writeValueAsString(hookRoot.toString())
                + "; process.argv[1]="
                + json.writeValueAsString(cli.toString())
                + "; await import("
                + json.writeValueAsString(cli.toUri().toString()) + ");\n");
        port = reservePort();
        brokerPort = port;
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        driver.startSpring(port, PROFILE, TOKEN, CAPABILITY, temporary,
                workspace, node);
        startHarness();
    }

    // The awaits total 480 s (5 x 60 for the Hook call, both first frames,
    // the deny and the completion, plus 2 x 90 for the two resumes), so 600
    // leaves 120 s for a hung wait to report its own description first.
    @Test
    @Timeout(600)
    void bothStreamsResumeTheHeldHookTurnOnMySql() throws Exception {
        String agent = driver.api("POST", "/v1/agents", definition(),
                "definition", 202).path("id").asText();
        String session = driver.createSession(agent, "gap");
        Observer publicCut = driver.openObserver("public", session, 0);
        Observer webShellCut = driver.openObserver("webshell", session, 0);
        String turn = driver.submit(session, "FG13E_HOLD");
        // The Hook is holding inside the worker. The tool-call frame is only
        // emitted once the call leaves the Hook, so both clients are cut on
        // the frames they already read, and the deny lands while neither is
        // connected.
        awaitHookCalled();
        publicCut.awaitFirstFrame();
        webShellCut.awaitFirstFrame();
        publicCut.abort();
        webShellCut.abort();
        // Read the cursors only after the readers stopped: a frame appended
        // between the read and the abort would otherwise be replayed on
        // resume and redden the union as a duplicate.
        long publicCutAt = publicCut.lastSequence();
        long webShellCutAt = webShellCut.lastSequence();
        // Release only now, so the deny cannot land before the cut.
        releaseHook();
        awaitDenied();
        driver.awaitCompleted(session, turn);
        List<JsonNode> publicView = driver.openObserver("public", session,
                publicCutAt).continueFrom(publicCut, session);
        List<JsonNode> webShellView = driver.openObserver("webshell", session,
                webShellCutAt).continueFrom(webShellCut, session);
        assertResumedView(publicView, publicCutAt);
        assertResumedView(webShellView, webShellCutAt);
        assertThat(evidenceEvents(evidence, "hook.call"))
                .as("one physical Hook call")
                .hasSize(1);
        assertThat(evidenceEvents(evidence, "hook.deny"))
                .as("the Hook answered once")
                .hasSize(1);
        assertThat(denialResults()).as("the model sees the denial once")
                .isEqualTo(1);
        assertThat(modelRequests.toString()).doesNotContain(PROOF);
        assertThat(modelFailure.get()).isNull();
    }

    /**
     * The denial reaches the model as one tool result for the emitted call.
     * A duplicated delivery, or a second physical call, would add another.
     */
    private long denialResults() {
        long count = 0;
        for (JsonNode message : modelRequests.getLast().path("messages")) {
            if ("tool".equals(message.path("role").asText())
                    && "call_FG13E_HOLD".equals(
                            message.path("tool_call_id").asText())
                    && message.toString().contains("FG13_DENIED")) {
                count++;
            }
        }
        return count;
    }

    private void awaitHookCalled() throws Exception {
        driver.waitFor(() -> assertThat(evidenceEvents(evidence, "hook.call"))
                .as("the Hook is holding inside the worker")
                .hasSize(1));
    }

    private void awaitDenied() throws Exception {
        driver.waitFor(() -> assertThat(evidenceEvents(evidence, "hook.deny"))
                .as("the Hook's deny landed while both clients were cut")
                .hasSize(1));
    }

    /**
     * The resumed view closed the gap the cut opened and carries one
     * completion. The byte-for-byte ledger check lives in {@code
     * continueFrom}; this names what the Hook-held turn put there: the
     * denied call's single failed terminal, after the cut, and one
     * completion, so a ledger that lost the deny or duplicated it reddens
     * even when transport matches it.
     */
    private void assertResumedView(List<JsonNode> union, long cutAt) {
        assertThat(union.size())
                .as("frames landed after the cut and the resume served them")
                .isGreaterThan((int) cutAt);
        List<JsonNode> denied = union.stream()
                .filter(frame -> "item.tool_call.updated".equals(
                        frame.path("type").asText()))
                .filter(frame -> "call_FG13E_HOLD".equals(frame.path("data")
                        .path("toolCallId").asText()))
                .filter(frame -> "failed".equals(frame.path("data")
                        .path("status").asText()))
                .toList();
        assertThat(denied).as("one failed terminal for the denied call: %s",
                union).hasSize(1);
        assertThat(denied.getFirst().path("sequence").asLong())
                .as("the deny landed after the cut, not before it")
                .isGreaterThan(cutAt);
        assertThat(union.stream().filter(frame -> "turn.completed".equals(
                frame.path("type").asText())).toList())
                .as("one completion, not one per reconnect: %s", union)
                .hasSize(1);
    }

    private void releaseHook() throws IOException {
        Files.writeString(Path.of(evidence + ".release"), "release");
    }

    private Map<String, Object> definition() {
        return Map.of("model", Map.of(), "instructions",
                "Read the workspace proof file.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile",
                        PROFILE)),
                "permission_policy", Map.of("approval_mode", "yolo"),
                "hook_catalog", Map.of("catalog_id", "fg13e-hooks",
                        "catalog_revision", 1, "definition_digest",
                        catalogDigest()));
    }

    private String catalogDigest() {
        return DigestUtils.sha256Hex(hookDigest + 1);
    }

    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode request = json.readTree(exchange.getRequestBody());
            modelRequests.add(request);
            String prompt = "";
            List<JsonNode> results = new ArrayList<>();
            for (JsonNode message : request.path("messages")) {
                if ("user".equals(message.path("role").asText())
                        && message.path("content").toString().contains(
                                "FG13E_")) {
                    String text = message.path("content").toString();
                    prompt = text.substring(text.lastIndexOf("FG13E_"))
                            .replaceAll("[^A-Z0-9_].*", "");
                    results.clear();
                } else if ("tool".equals(message.path("role").asText())) {
                    results.add(message);
                }
            }
            assertThat(prompt).isNotBlank();
            List<String> names = new ArrayList<>();
            request.path("tools").forEach(tool -> names.add(
                    tool.at("/function/name").asText()));
            assertThat(names).contains("read_file");
            boolean call = results.isEmpty();
            var chunk = json.createObjectNode().put("id", "hook-stream-gap")
                    .put("object", "chat.completion.chunk").put("created", 0)
                    .put("model", "hook-stream-fixture");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            if (call) {
                delta.putArray("tool_calls").addObject().put("index", 0)
                        .put("id", "call_" + prompt).put("type", "function")
                        .putObject("function").put("name", "read_file")
                        .put("arguments", json.writeValueAsString(
                                Map.of("file_path", "proof.txt")));
            } else {
                delta.put("content", "FG13E_DONE_" + prompt);
            }
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", call ? "tool_calls" : "stop");
            byte[] response = (first + "data: "
                    + json.writeValueAsString(chunk)
                    + "\n\ndata: [DONE]\n\n").getBytes(
                            StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "text/event-stream");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
    }

    private void startHarness() throws Exception {
        Path home = Files.createDirectory(temporary.resolve("home-" + ++boots));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:"
                + model.getAddress().getPort() + "/v1";
        json.writeValue(config.resolve("settings.json").toFile(),
                Map.of("security", Map.of("auth", Map.of("selectedType",
                        "openai")), "telemetry", Map.of("enabled", false),
                        "model", Map.of("name", "extension-fixture"),
                        "modelProviders", Map.of("openai", List.of(Map.of(
                                "id", "extension-fixture", "envKey",
                                "OPENAI_API_KEY", "baseUrl", modelUrl)))));
        Path healthFile = home.resolve("runtime")
                .resolve("hosted-harness-health.json");
        Path harnessLog = temporary.resolve("harness-" + boots + ".log");
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--require-auth", "--no-web",
                "--workspace", temporary.resolve("decoy").toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:"
                        + brokerPort, "--managed-runtime-broker-token", TOKEN)
                .directory(temporary.resolve("decoy").toFile())
                .redirectErrorStream(true)
                .redirectOutput(harnessLog.toFile());
        var env = builder.environment();
        env.clear();
        env.put("PATH", System.getenv("PATH"));
        env.putAll(Map.of("HOME", home.toString(), "QWEN_HOME",
                config.toString(), "QWEN_RUNTIME_DIR",
                home.resolve("runtime").toString(),
                "QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString(),
                "OPENAI_API_KEY",
                "fixture-only", "OPENAI_BASE_URL", modelUrl,
                "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", CAPABILITY,
                "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
        env.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", "harness-1");
        env.put("QWEN_MANAGED_HARNESS_WORK_URL", "http://127.0.0.1:" + port);
        for (String key : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH",
                "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            env.put(key, home.resolve(key + ".json").toString());
        }
        harness = builder.start();
        HostedGateTestSupport.awaitHarnessHealth(harness, healthFile, harnessLog);
        HostedGateTestSupport.awaitHarnessContract(driver.spring());
    }

    @AfterEach
    void stop() {
        try {
            driver.stop(Path.of("target/fg13-cases", "fg13e", tenant),
                    List.of("processes.jsonl", "harness-" + boots + ".log"),
                    model, modelExecutor, harness);
        } finally {
            try {
                if (hookRoot != null) {
                    try (var units = Files.list(hookRoot)) {
                        for (Path unit : units.toList()) {
                            if (Files.exists(unit.resolve("cgroup.kill"))) {
                                Files.writeString(unit.resolve("cgroup.kill"),
                                        "1");
                            }
                        }
                    }
                    try (var entries = Files.walk(hookRoot)) {
                        for (Path entry : entries.filter(Files::isDirectory)
                                .sorted(Comparator.reverseOrder()).toList()) {
                            Files.deleteIfExists(entry);
                        }
                    }
                }
            } catch (IOException ignored) {
                // Best effort: a still-populated unit keeps the subtree.
            }
        }
    }
}
