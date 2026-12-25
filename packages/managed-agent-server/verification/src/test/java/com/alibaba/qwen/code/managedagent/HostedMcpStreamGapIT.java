package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.managedagent.HostedStreamGapSupport.Observer;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.attachment;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.evidenceEvents;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;

// FG12f (issue #14447): the Hosted MCP stream-gap gates. One MCP tool call is
// parked inside the stdio fixture while a client reads the Session stream,
// the client is cut mid-call, and the resumed client must continue the same
// ledger exactly once. The public route resumes with Last-Event-ID, the
// WebShell route with afterSequence; a cursor that is ignored replays and
// reddens the union, it does not time out. The FG12e cell replaces the
// Runtime MCP connection itself while the call is held.
class HostedMcpStreamGapIT {
    private static final String PROFILE = "hosted-workspace-mcp/1";
    private static final String TOKEN = "extension-process-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    // The only prompt sent after the Runtime replacement, so the only call
    // revision 2 answers.
    private static final String REPLACED = "EXT_REPLACED";
    private final ObjectMapper json = new ObjectMapper();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure =
            new AtomicReference<>();
    private final HostedStreamGapSupport driver = new HostedStreamGapSupport(
            "fg12f", "HOSTED_MCP_STREAM_GAP_EVIDENCE", tenant, json,
            modelRequests, modelFailure);
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private Path cli;
    private Path workspace;
    private Path evidence;
    private String node;
    private String mcpDigest;
    private int port;
    private int brokerPort;
    private int boots;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private Process harness;

    @BeforeEach
    void boot() throws Exception {
        assertThat(System.getProperty("mysql.url"))
                .as("FG12f requires a disposable MySQL")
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
        evidence = temporary.resolve("processes.jsonl");
        Path program = temporary.resolve("extension-process.mjs");
        try (var resource = getClass().getResourceAsStream(
                "/hosted-extension-process.mjs")) {
            assertThat(resource).isNotNull();
            Files.copy(resource, program);
        }
        mcpDigest = DigestUtils.sha256Hex("mcp:" + Files.readString(program));
        List<Map<String, Object>> servers = new ArrayList<>();
        for (int revision = 1; revision <= 2; revision++) {
            servers.add(Map.of("tenantId", tenant, "workspaceId", "workspace",
                    "serverId", "fixture", "serverRevision", revision,
                    "definitionDigest",
                    DigestUtils.sha256Hex(mcpDigest + revision), "transport",
                    "stdio", "command", node, "args",
                    List.of(program.toString(), "mcp", evidence.toString(),
                            Integer.toString(revision))));
        }
        json.writeValue(temporary.resolve("mcp.json").toFile(),
                Map.of("version", 1, "servers", servers));
        Path worker = temporary.resolve("worker.mjs");
        Files.writeString(worker, "process.env.QWEN_MANAGED_MCP_CONFIG="
                + json.writeValueAsString(
                        temporary.resolve("mcp.json").toString())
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

    @Test
    @Timeout(240)
    void publicStreamResumesTheHeldToolCallWithLastEventIdOnMySql()
            throws Exception {
        String agent = driver.api("POST", "/v1/agents", definition(1),
                "definition", 202).path("id").asText();
        String session = driver.createSession(agent, "public");
        Observer cut = driver.openObserver("public", session, 0);
        String turn = driver.submit(session, "EXT_HOLD");
        holdParked();
        cut.awaitFrameType("item.tool_call.updated");
        cut.abort();
        release();
        driver.awaitCompleted(session, turn);
        Observer resumed = driver.openObserver("public", session,
                cut.lastSequence());
        List<JsonNode> union = resumed.continueFrom(cut, session);
        assertOneToolResult(union);
        assertOneEffect();
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(240)
    void webShellStreamResumesTheHeldToolCallWithAfterSequenceOnMySql()
            throws Exception {
        String agent = driver.api("POST", "/v1/agents", definition(1),
                "definition", 202).path("id").asText();
        String session = driver.createSession(agent, "webshell");
        Observer cut = driver.openObserver("webshell", session, 0);
        String turn = driver.submit(session, "EXT_HOLD");
        holdParked();
        cut.awaitFrameType("item.tool_call.updated");
        cut.abort();
        release();
        driver.awaitCompleted(session, turn);
        Observer resumed = driver.openObserver("webshell", session,
                cut.lastSequence());
        List<JsonNode> union = resumed.continueFrom(cut, session);
        assertOneToolResult(union);
        assertOneEffect();
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(240)
    void configurationReplacementDuringTheHeldCallKeepsTheStreamOnMySql()
            throws Exception {
        String agent = driver.api("POST", "/v1/agents", definition(1),
                "definition", 202).path("id").asText();
        String session = driver.createSession(agent, "replace");
        Observer cut = driver.openObserver("public", session, 0);
        String turn = driver.submit(session, "EXT_HOLD");
        holdParked();
        cut.awaitFrameType("item.tool_call.updated");
        cut.abort();
        // The replacement lands while the call is parked: a new MCP server
        // revision is committed to the Agent, while the running Session
        // stays pinned to revision 1 and the stream it is reading must not
        // gain, lose or reorder a frame.
        assertThat(driver.api("POST", "/v1/agents/" + agent, definition(2),
                "revision-two", 202).path("revision").asText())
                .isEqualTo("2");
        release();
        driver.awaitCompleted(session, turn);
        Observer resumed = driver.openObserver("public", session,
                cut.lastSequence());
        List<JsonNode> union = resumed.continueFrom(cut, session);
        assertOneToolResult(union);
        assertOneEffect();
        assertThat(driver.jdbc().queryForObject("SELECT agent_revision FROM"
                + " ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session))
                .as("the running Session keeps the revision it started on")
                .isEqualTo("1");
        assertThat(driver.jdbc().queryForObject("SELECT COUNT(*) FROM"
                + " ma_agent_definition WHERE tenant_id = ? AND agent_id = ?"
                + " AND revision = 2", Integer.class, tenant, agent))
                .as("the replacement is stored once")
                .isEqualTo(1);
        assertThat(evidenceEvents(evidence, "mcp.start"))
                .as("the held call keeps the server it started on")
                .hasSize(1);
        assertThat(modelFailure.get()).isNull();
    }

    /**
     * FG12e (issue #14447): the Runtime MCP connection itself is replaced
     * while the call is held and both streams are cut. Spring never sends
     * an explicit replacement, so the case sends the Harness-private
     * configure command under the attachment Spring holds for its own
     * Session. The Runtime opens revision 2 beside revision 1 and retires
     * revision 1 only once its held call drains: both streams resume with
     * no gap and no duplicate, the held call is answered once by the
     * connection it started on, and the next call runs on the replacement.
     */
    @Test
    @Timeout(240)
    void runtimeConnectionReplacementDuringTheHeldCallKeepsBothStreamsOnMySql()
            throws Exception {
        String agent = driver.api("POST", "/v1/agents", definition(1),
                "definition", 202).path("id").asText();
        String session = driver.createSession(agent, "connection");
        Observer cutPublic = driver.openObserver("public", session, 0);
        Observer cutWebShell = driver.openObserver("webshell", session, 0);
        String turn = driver.submit(session, "EXT_HOLD");
        holdParked();
        cutPublic.awaitFrameType("item.tool_call.updated");
        cutWebShell.awaitFrameType("item.tool_call.updated");
        cutPublic.abort();
        cutWebShell.abort();
        JsonNode original = evidenceEvents(evidence, "mcp.start").getFirst();
        long held = evidenceEvents(evidence, "mcp.hold").getFirst()
                .path("pid").asLong();
        assertThat(held).as("the held call runs on revision 1")
                .isEqualTo(original.path("pid").asLong());

        JsonNode configured = harness("POST", "/session/" + session
                + "/mcp/configurations", Map.of("operationId",
                        UUID.randomUUID().toString(), "expectedRevision", 1,
                        "server", Map.of("serverId", "fixture",
                                "serverRevision", 2, "definitionDigest",
                                DigestUtils.sha256Hex(mcpDigest + 2))),
                session, 202);
        assertThat(configured.path("state").asText()).isEqualTo("settled");
        List<JsonNode> starts = evidenceEvents(evidence, "mcp.start");
        assertThat(starts.stream().map(start -> start.path("revision")
                .asInt()).toList())
                .as("the replacement starts its own server process")
                .containsExactly(1, 2);
        long replacement = starts.getLast().path("pid").asLong();
        assertThat(replacement).isNotEqualTo(held);
        assertThat(alive(held))
                .as("revision 1 is retiring, not closed, while its call holds")
                .isTrue();
        List<JsonNode> records = configurations(session);
        assertThat(records.stream().map(record -> record.path("configRevision")
                .asInt() + "/" + record.path("serverRevision").asInt() + "/"
                + record.at("/run/state").asText()).toList())
                .as("the replacement is a second settled configuration")
                .containsExactly("1/1/settled", "2/2/settled");
        assertThat(records.getLast().path("connectionGeneration").asLong())
                .as("the replacement is a new connection generation")
                .isGreaterThan(records.getFirst().path("connectionGeneration")
                        .asLong());
        JsonNode catalog = driver.api("GET", "/v1/agents/sessions/" + session
                + "/mcp-catalog", null, null, 200);
        assertThat(catalog.at("/servers/0/server_revision").asInt())
                .as("the public catalog shows the committed replacement")
                .isEqualTo(2);
        assertThat(evidenceEvents(evidence, "mcp.effect"))
                .as("the replacement neither resends nor settles the call")
                .isEmpty();

        release();
        driver.awaitCompleted(session, turn);
        Observer resumedPublic = driver.openObserver("public", session,
                cutPublic.lastSequence());
        Observer resumedWebShell = driver.openObserver("webshell", session,
                cutWebShell.lastSequence());
        assertOneToolResult(resumedPublic.continueFrom(cutPublic, session));
        assertOneToolResult(resumedWebShell.continueFrom(cutWebShell,
                session));
        assertOneEffect();
        assertThat(evidenceEvents(evidence, "mcp.effect").getFirst()
                .path("pid").asLong())
                .as("the connection the call started on answers it")
                .isEqualTo(held);
        driver.waitFor(() -> assertThat(alive(held))
                .as("revision 1 closes once its call drained").isFalse());
        assertThat(alive(replacement)).isTrue();

        String next = driver.submit(session, REPLACED);
        driver.awaitCompleted(session, next);
        List<JsonNode> effects = evidenceEvents(evidence, "mcp.effect");
        assertThat(effects.stream().map(effect -> effect.path("value")
                .asText() + "@" + effect.path("pid").asLong()).toList())
                .as("the next call runs on the replacement, the held one"
                        + " is not repeated")
                .containsExactly("EXT_HOLD@" + held,
                        REPLACED + "@" + replacement);
        assertThat(Files.readAllLines(workspace.resolve("mcp-proof.jsonl")))
                .hasSize(2);
        assertThat(evidenceEvents(evidence, "mcp.start"))
                .as("no third server process")
                .hasSize(2);
        assertThat(modelFailure.get()).isNull();
    }

    private static boolean alive(long pid) {
        return ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false);
    }

    /** The Session's MCP configuration records by revision. */
    private List<JsonNode> configurations(String session) {
        return HostedGateTestSupport.extensionRecords(driver.jdbc(), tenant,
                session, "mcp_configuration").stream()
                .sorted(java.util.Comparator.comparingInt(record -> record
                        .path("configRevision").asInt()))
                .toList();
    }

    /**
     * A Harness-private command under Spring's attachment to the Session:
     * the client id its attach minted and the boot it attached to.
     */
    private JsonNode harness(String method, String path, Object body,
            String session, int expected) throws Exception {
        HarnessSessionRef attachment = attachment(
                driver.spring().getBean(HarnessConnector.class), session);
        assertThat(attachment).as("Spring's attachment to %s", session)
                .isNotNull();
        var reply = HostedGateTestSupport.sendPullSessionRequest(
                driver.spring(), tenant, session, null, method, path,
                Map.of("X-Qwen-Client-Id", attachment.getHarnessClientId(),
                        "X-Qwen-Harness-Protocol-Version", "1",
                        "X-Qwen-Harness-Boot-Id", attachment.getHarnessBootId(),
                        "Content-Type", "application/json"),
                json.writeValueAsBytes(body), Duration.ofSeconds(60));
        assertThat(reply).as("%s %s reply", method, path).isNotNull();
        String responseBody = reply.body() == null ? ""
                : new String(reply.body(), StandardCharsets.UTF_8);
        assertThat(reply.status()).as("%s %s: %s", method, path, responseBody)
                .isEqualTo(expected);
        return json.readTree(responseBody);
    }

    /** All four cases pin the physical side effect, not only the frame. */
    private void assertOneEffect() throws Exception {
        List<JsonNode> effects = evidenceEvents(evidence, "mcp.effect");
        assertThat(effects).as("the held call appends exactly once")
                .hasSize(1);
        assertThat(effects.getFirst().path("value").asText())
                .isEqualTo("EXT_HOLD");
        Path proof = workspace.resolve("mcp-proof.jsonl");
        assertThat(proof).as("the fixture effect file").exists();
        assertThat(Files.readAllLines(proof))
                .as("one durable proof row, not one per connection")
                .hasSize(1);
    }

    private void holdParked() throws Exception {
        driver.waitFor(() -> assertThat(evidenceEvents(evidence, "mcp.hold"))
                .as("the fixture parked the call")
                .hasSize(1));
    }

    private void release() throws IOException {
        Files.writeString(workspace.resolve("EXT_HOLD.release"), "release");
    }

    /**
     * The union carries the tool result once. The MCP tool call is the only
     * tool of this turn, so its completion frame is the one the cut client
     * may have missed and the resumed client must deliver exactly once.
     */
    private void assertOneToolResult(List<JsonNode> union) {
        List<JsonNode> completed = union.stream()
                .filter(frame -> "item.tool_call.updated".equals(
                        frame.path("type").asText()))
                .filter(frame -> "completed".equals(frame.path("data").path(
                        "status").asText()))
                .toList();
        assertThat(completed)
                .as("the held call's result lands exactly once: %s", union)
                .hasSize(1);
    }

    private Map<String, Object> definition(int revision) {
        return Map.of("model", Map.of(), "instructions",
                "Call the published MCP proof tool.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile",
                        PROFILE)),
                "permission_policy", Map.of("approval_mode", "yolo"),
                "mcp_servers", List.of(Map.of("server_id", "fixture",
                        "server_revision", revision, "definition_digest",
                        DigestUtils.sha256Hex(mcpDigest + revision))));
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
                                "EXT_")) {
                    String text = message.path("content").toString();
                    prompt = text.substring(text.lastIndexOf("EXT_"))
                            .replaceAll("[^A-Z_].*", "");
                    results.clear();
                } else if ("tool".equals(message.path("role").asText())) {
                    results.add(message);
                }
            }
            assertThat(prompt).isNotBlank();
            List<String> mcpTool = new ArrayList<>();
            request.path("tools").forEach(tool -> {
                if (tool.at("/function/name").asText().startsWith("mcp_")) {
                    mcpTool.add(tool.at("/function/name").asText());
                }
            });
            assertThat(mcpTool).hasSize(1);
            int step = results.size();
            boolean call = step == 0;
            var chunk = json.createObjectNode().put("id", "stream-gap")
                    .put("object", "chat.completion.chunk").put("created", 0)
                    .put("model", "extension-fixture");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            if (call) {
                delta.putArray("tool_calls").addObject().put("index", 0)
                        .put("id", "call_" + prompt + "_0").put("type",
                                "function")
                        .putObject("function").put("name", mcpTool.getFirst())
                        .put("arguments", json.writeValueAsString(
                                Map.of("value", prompt)));
            } else {
                assertThat(results.getLast().toString()).contains("EXT_MCP_"
                        + (REPLACED.equals(prompt) ? 2 : 1) + "_" + prompt);
                delta.put("content", "FG12F_DONE_" + prompt);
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
                "QWEN_HOSTED_LIFECYCLE_V2_PROFILES", PROFILE,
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
        driver.stop(Path.of("target/fg12-cases", "fg12f", tenant), List.of(),
                model, modelExecutor, harness);
    }
}
