package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.managedagent.HostedStreamGapSupport.Observer;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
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
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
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
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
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
    private static final String HTTP_SERVER = "fixture-http";
    private final ObjectMapper json = new ObjectMapper();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure =
            new AtomicReference<>();
    private final List<Integer> httpHoldRevisions =
            new CopyOnWriteArrayList<>();
    private final List<String> httpEffects = new CopyOnWriteArrayList<>();
    private final List<Integer> httpDeletes = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> httpMcpFailure =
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
    private String httpMcpDigest;
    private int port;
    private int brokerPort;
    private int boots;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private HttpServer httpMcp;
    private ExecutorService httpMcpExecutor;
    private ExecutorService caseExecutor;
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
        httpMcp = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        httpMcpExecutor = Executors.newVirtualThreadPerTaskExecutor();
        httpMcp.setExecutor(httpMcpExecutor);
        httpMcp.createContext("/mcp/1", exchange -> httpMcpReply(exchange, 1));
        httpMcp.createContext("/mcp/2", exchange -> httpMcpReply(exchange, 2));
        httpMcp.start();
        caseExecutor = Executors.newVirtualThreadPerTaskExecutor();
        httpMcpDigest = DigestUtils.sha256Hex("mcp-http:"
                + httpMcp.getAddress().getPort());
        List<Map<String, Object>> servers = new ArrayList<>();
        for (int revision = 1; revision <= 2; revision++) {
            servers.add(Map.of("tenantId", tenant, "workspaceId", "workspace",
                    "serverId", "fixture", "serverRevision", revision,
                    "definitionDigest",
                    DigestUtils.sha256Hex(mcpDigest + revision), "transport",
                    "stdio", "command", node, "args",
                    List.of(program.toString(), "mcp", evidence.toString(),
                            Integer.toString(revision))));
            servers.add(Map.of("tenantId", tenant, "workspaceId", "workspace",
                    "serverId", HTTP_SERVER, "serverRevision", revision,
                    "definitionDigest",
                    DigestUtils.sha256Hex(httpMcpDigest + revision),
                    "transport", "streamable-http", "url",
                    "http://127.0.0.1:" + httpMcp.getAddress().getPort()
                            + "/mcp/" + revision));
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

    /**
     * FG12e (issue #15750): replacement sent through Spring's Session MCP
     * management route (#15119) is refused while a Turn is active — both at
     * Spring's idle gate ({@code 409 turn_active}) and at the Harness
     * management route ({@code 409 hosted_turn_active}) — leaving the held
     * call on revision 1, and succeeds once the Session becomes idle.
     */
    @Test
    @Timeout(240)
    void sessionMcpManagementRouteRefusesDuringActiveTurnAndReplacesWhenIdleOnMySql()
            throws Exception {
        String agent = driver.api("POST", "/v1/agents", definition(1),
                "definition", 202).path("id").asText();
        String session = driver.createSession(agent, "mgmt-route");
        String turn = driver.submit(session, "EXT_HOLD");
        holdParked();
        JsonNode original = evidenceEvents(evidence, "mcp.start").getFirst();
        long held = evidenceEvents(evidence, "mcp.hold").getFirst()
                .path("pid").asLong();
        assertThat(held).isEqualTo(original.path("pid").asLong());

        Map<String, Object> publicEdit = Map.of(
                "action", "edit",
                "serverId", "fixture",
                "expectedRevision", 0,
                "server", Map.of("serverId", "fixture", "serverRevision", 2,
                        "definitionDigest",
                        DigestUtils.sha256Hex(mcpDigest + 2)));
        JsonNode springRefusal = driver.api("POST", "/v1/agents/sessions/"
                + session + "/mcp-management/commands", publicEdit,
                "mgmt-active-turn", 409);
        assertThat(springRefusal.at("/error/code").asText())
                .as("Spring refuses MCP management while a Turn is active: %s",
                        springRefusal)
                .isEqualTo("turn_active");

        JsonNode harnessRefusal = harness("POST", "/session/" + session
                + "/mcp/management", Map.of(
                        "operationId", UUID.randomUUID().toString(),
                        "actorKey", DigestUtils.sha256Hex("actor"),
                        "action", "edit",
                        "serverId", "fixture",
                        "expectedRevision", 0,
                        "server", Map.of("serverId", "fixture",
                                "serverRevision", 2, "definitionDigest",
                                DigestUtils.sha256Hex(mcpDigest + 2))),
                session, 409);
        assertThat(harnessRefusal.path("code").asText())
                .as("Harness refuses MCP management while a Turn is active: %s",
                        harnessRefusal)
                .isEqualTo("hosted_turn_active");

        assertThat(evidenceEvents(evidence, "mcp.start"))
                .as("neither refusal starts revision 2")
                .hasSize(1);
        assertThat(configurations(session)).hasSize(1);
        assertThat(driver.api("GET", "/v1/agents/sessions/" + session
                + "/mcp-catalog", null, null, 200)
                .at("/servers/0/server_revision").asInt())
                .isEqualTo(1);

        release();
        driver.awaitCompleted(session, turn);
        assertOneEffect();
        assertThat(evidenceEvents(evidence, "mcp.effect").getFirst()
                .path("pid").asLong()).isEqualTo(held);

        JsonNode replaced = publicApi("POST", "/v1/agents/sessions/" + session
                + "/mcp-management/commands", publicEdit, "mgmt-idle-edit",
                Duration.ofSeconds(60), 200);
        assertThat(replaced.path("revision").asInt()).isEqualTo(1);
        assertThat(replaced.at("/operation/state").asText())
                .as("idle management edit settles: %s", replaced)
                .isEqualTo("settled");
        List<JsonNode> starts = evidenceEvents(evidence, "mcp.start");
        assertThat(starts.stream().map(start -> start.path("revision")
                .asInt()).toList())
                .containsExactly(1, 2);
        long replacement = starts.getLast().path("pid").asLong();
        assertThat(replacement).isNotEqualTo(held);
        driver.waitFor(() -> assertThat(alive(held))
                .as("management edit drains and retires revision 1")
                .isFalse());
        assertThat(driver.api("GET", "/v1/agents/sessions/" + session
                + "/mcp-catalog", null, null, 200)
                .at("/servers/0/server_revision").asInt())
                .isEqualTo(2);

        String next = driver.submit(session, REPLACED);
        driver.awaitCompleted(session, next);
        assertThat(evidenceEvents(evidence, "mcp.effect").stream()
                .map(effect -> effect.path("value").asText() + "@"
                        + effect.path("pid").asLong())
                .toList())
                .containsExactly("EXT_HOLD@" + held,
                        REPLACED + "@" + replacement);
        assertThat(Files.readAllLines(workspace.resolve("mcp-proof.jsonl")))
                .hasSize(2);
        assertThat(modelFailure.get()).isNull();
    }

    /**
     * FG12e (issue #15750): a configuration replacement sent while a raw
     * {@code mcp_operation} is parked in flight is refused with
     * {@code 409 hosted_mcp_operation_active} while {@code mcpBusy} is set,
     * leaves revision 1 untouched, and succeeds once the raw operation
     * settles.
     */
    @Test
    @Timeout(240)
    void replacementRefusedWhileRawMcpOperationIsInFlightOnMySql()
            throws Exception {
        String agent = driver.api("POST", "/v1/agents", definition(1),
                "definition", 202).path("id").asText();
        String session = driver.createSession(agent, "raw-op-inflight");
        String warmup = driver.submit(session, "EXT_WARMUP");
        driver.awaitCompleted(session, warmup);
        long originalPid = evidenceEvents(evidence, "mcp.start").getFirst()
                .path("pid").asLong();
        String rawOperationId = UUID.randomUUID().toString();
        Future<JsonNode> rawOperation = caseExecutor.submit(() -> harness(
                "POST", "/session/" + session + "/mcp/operations", Map.of(
                        "operationId", rawOperationId,
                        "serverId", "fixture",
                        "request", Map.of("kind", "resource_read",
                                "uri", "ext://hold")),
                session, 202));
        driver.waitFor(() -> {
            if (rawOperation.isDone()) {
                rawOperation.get();
            }
            assertThat(evidenceEvents(evidence, "mcp.raw.hold"))
                    .as("raw resource_read is parked on revision 1")
                    .hasSize(1);
        });
        assertThat(evidenceEvents(evidence, "mcp.raw.hold").getFirst()
                .path("pid").asLong())
                .isEqualTo(originalPid);

        JsonNode refused = harness("POST", "/session/" + session
                + "/mcp/configurations", Map.of(
                        "operationId", UUID.randomUUID().toString(),
                        "expectedRevision", 1,
                        "server", Map.of("serverId", "fixture",
                                "serverRevision", 2, "definitionDigest",
                                DigestUtils.sha256Hex(mcpDigest + 2))),
                session, 409);
        assertThat(refused.path("code").asText())
                .as("configure during raw mcp_operation: %s", refused)
                .isEqualTo("hosted_mcp_operation_active");
        assertThat(rawOperation.isDone()).isFalse();
        assertThat(evidenceEvents(evidence, "mcp.start")).hasSize(1);
        assertThat(configurations(session).stream()
                .map(record -> record.path("configRevision").asInt() + "/"
                        + record.path("serverRevision").asInt() + "/"
                        + record.at("/run/state").asText())
                .toList())
                .containsExactly("1/1/settled");
        assertThat(driver.api("GET", "/v1/agents/sessions/" + session
                + "/mcp-catalog", null, null, 200)
                .at("/servers/0/server_revision").asInt())
                .isEqualTo(1);

        Files.writeString(workspace.resolve("EXT_RAW_HOLD.release"), "release");
        JsonNode rawSettled = rawOperation.get(60, TimeUnit.SECONDS);
        assertThat(rawSettled.path("state").asText()).isEqualTo("settled");
        assertThat(rawSettled.at("/response/contents/0/text").asText())
                .isEqualTo("EXT_MCP_1_RAW_HOLD");
        assertThat(evidenceEvents(evidence, "mcp.raw.effect")).hasSize(1);
        assertThat(evidenceEvents(evidence, "mcp.raw.effect").getFirst()
                .path("pid").asLong())
                .isEqualTo(originalPid);

        JsonNode configured = harness("POST", "/session/" + session
                + "/mcp/configurations", Map.of(
                        "operationId", UUID.randomUUID().toString(),
                        "expectedRevision", 1,
                        "server", Map.of("serverId", "fixture",
                                "serverRevision", 2, "definitionDigest",
                                DigestUtils.sha256Hex(mcpDigest + 2))),
                session, 202);
        assertThat(configured.path("state").asText()).isEqualTo("settled");
        List<JsonNode> starts = evidenceEvents(evidence, "mcp.start");
        assertThat(starts.stream().map(start -> start.path("revision")
                .asInt()).toList())
                .containsExactly(1, 2);
        long replacement = starts.getLast().path("pid").asLong();
        driver.waitFor(() -> assertThat(alive(originalPid))
                .as("idle revision 1 closes after replacement")
                .isFalse());
        assertThat(driver.api("GET", "/v1/agents/sessions/" + session
                + "/mcp-catalog", null, null, 200)
                .at("/servers/0/server_revision").asInt())
                .isEqualTo(2);

        String next = driver.submit(session, REPLACED);
        driver.awaitCompleted(session, next);
        assertThat(evidenceEvents(evidence, "mcp.effect").stream()
                .map(effect -> effect.path("value").asText() + "@"
                        + effect.path("pid").asLong())
                .toList())
                .containsExactly("EXT_WARMUP@" + originalPid,
                        REPLACED + "@" + replacement);
        assertThat(modelFailure.get()).isNull();
    }

    /**
     * FG12e (issue #15750): a retiring revision 1 connection whose detached
     * descendant holds inherited stdout open past the 5 s drain timeout keeps
     * replacement revision 2 healthy for subsequent tool calls while holding
     * lifecycle close in {@code releasing} / HTTP 503 with the storage holder
     * booked until physical stdout closure settles both configurations.
     */
    @Test
    @Timeout(240)
    void retiringConnectionFailingToDrainKeepsReplacementHealthyAndBlocksCloseOnMySql()
            throws Exception {
        long holderPid = -1L;
        try {
            String agent = driver.api("POST", "/v1/agents", definition(1),
                    "definition", 202).path("id").asText();
            String session = driver.createSession(agent, "retiring-drain-fail");
            Files.writeString(workspace.resolve("EXT_HOLD.keep-stdout"),
                    "hold");
            String turn = driver.submit(session, "EXT_HOLD");
            holdParked();
            driver.waitFor(() -> assertThat(evidenceEvents(evidence,
                    "mcp.stdout_holder_start"))
                    .as("detached stdout holder started on revision 1")
                    .hasSize(1));
            holderPid = evidenceEvents(evidence, "mcp.stdout_holder_start")
                    .getFirst().path("pid").asLong();
            long held = evidenceEvents(evidence, "mcp.hold").getFirst()
                    .path("pid").asLong();

            JsonNode configured = harness("POST", "/session/" + session
                    + "/mcp/configurations", Map.of(
                            "operationId", UUID.randomUUID().toString(),
                            "expectedRevision", 1,
                            "server", Map.of("serverId", "fixture",
                                    "serverRevision", 2, "definitionDigest",
                                    DigestUtils.sha256Hex(mcpDigest + 2))),
                    session, 202);
            assertThat(configured.path("state").asText()).isEqualTo("settled");
            long replacement = evidenceEvents(evidence, "mcp.start").getLast()
                    .path("pid").asLong();
            assertThat(replacement).isNotEqualTo(held);

            release();
            driver.awaitCompleted(session, turn);
            assertOneEffect();
            driver.waitFor(() -> assertThat(alive(held))
                    .as("revision 1 server process exits on stdin close")
                    .isFalse());
            assertThat(alive(holderPid))
                    .as("detached descendant still holds inherited stdout")
                    .isTrue();
            assertThat(alive(replacement)).isTrue();

            String next = driver.submit(session, REPLACED);
            driver.awaitCompleted(session, next);
            assertThat(evidenceEvents(evidence, "mcp.effect").stream()
                    .map(effect -> effect.path("value").asText() + "@"
                            + effect.path("pid").asLong())
                    .toList())
                    .as("replacement stays healthy while predecessor fails"
                            + " to drain")
                    .containsExactly("EXT_HOLD@" + held,
                            REPLACED + "@" + replacement);

            OperationRecord close = admitClose(session);
            String closeId = close.operationId();
            long claimGeneration = close.claimGeneration();
            driveLifecycle(session, closeId, claimGeneration, "effects");
            driver.jdbc().update("UPDATE ma_session_head SET phase = 'DRAINING'"
                    + " WHERE tenant_id = ? AND harness_session_id = ?"
                    + " AND operation_id = ?", tenant, session, closeId);
            driveLifecycle(session, closeId, claimGeneration,
                    "prepare_resources");

            HarnessRequestStore.Reply refused = rawHarness("POST", "/session/"
                    + session + "/lifecycle", lifecycleBody(session, closeId,
                            claimGeneration, "settle_resources"), session);
            String refusedBody = bodyOf(refused);
            assertThat(refused.status())
                    .as("close must refuse while retiring stdout stays open:"
                            + " %s", refusedBody)
                    .isEqualTo(503);
            assertThat(json.readTree(refusedBody).path("code").asText())
                    .isEqualTo("workspace_lifecycle_resources_unsettled");
            assertThat(alive(holderPid)).isTrue();
            List<JsonNode> duringRefusal = configurations(session);
            assertThat(duringRefusal.getFirst().path("releaseState").asText())
                    .as("undrained retiring predecessor stays releasing")
                    .isEqualTo("releasing");
            assertThat(storageHolders(session))
                    .as("storage holder stays booked while predecessor holds"
                            + " stdout")
                    .isEqualTo(1);
            assertThat(runtimeSessionStates(session))
                    .as("runtime binding stays READY before physical close")
                    .containsExactly("READY");

            Files.writeString(workspace.resolve("EXT_HOLD.release-stdout"),
                    "release");
            driver.waitFor(() -> assertThat(evidenceEvents(evidence,
                    "mcp.stdout_holder_exit")).hasSize(1));
            long exitedHolder = holderPid;
            driver.waitFor(() -> assertThat(alive(exitedHolder)).isFalse());

            HarnessRequestStore.Reply settled = null;
            for (int attempt = 0; attempt < 40 && settled == null; attempt++) {
                HarnessRequestStore.Reply reply = rawHarness("POST",
                        "/session/" + session + "/lifecycle",
                        lifecycleBody(session, closeId, claimGeneration,
                                "settle_resources"), session);
                if (reply.status() == 200) {
                    settled = reply;
                    break;
                }
                String body = bodyOf(reply);
                assertThat(json.readTree(body).path("code").asText())
                        .as("retry settle: %s", body)
                        .isIn("workspace_lifecycle_resources_unsettled",
                                "hosted_turn_active");
                Thread.sleep(500);
            }
            assertThat(settled)
                    .as("settle completes once retiring stdout closes")
                    .isNotNull();
            assertThat(configurations(session).stream()
                    .map(record -> record.path("configRevision").asInt() + "/"
                            + record.path("releaseState").asText())
                    .toList())
                    .containsExactly("1/released", "2/released");
            assertThat(storageHolders(session)).isZero();
            assertThat(runtimeSessionStates(session))
                    .containsExactly("RELEASED");
            assertThat(modelFailure.get()).isNull();
        } finally {
            try {
                Files.writeString(workspace.resolve("EXT_HOLD.release-stdout"),
                        "cleanup");
            } catch (IOException ignored) {
                // Workspace may already be cleaned up.
            }
            if (holderPid > 0) {
                ProcessHandle.of(holderPid)
                        .ifPresent(ProcessHandle::destroyForcibly);
            }
        }
    }

    /**
     * FG12e (issue #15750): a non-stdio ({@code streamable-http}) MCP
     * connection replaced during a held tool call preserves both public and
     * WebShell streams without gap or duplicate, defers session termination
     * ({@code DELETE}) on revision 1 until the held call settles, and routes
     * the next call to revision 2 with zero stdio processes spawned.
     */
    @Test
    @Timeout(240)
    void streamableHttpReplacementDuringHeldCallKeepsBothStreamsOnMySql()
            throws Exception {
        String agent = driver.api("POST", "/v1/agents",
                definition(HTTP_SERVER, httpMcpDigest, 1),
                "http-definition", 202).path("id").asText();
        String session = driver.createSession(agent, "http-connection");
        Observer cutPublic = driver.openObserver("public", session, 0);
        Observer cutWebShell = driver.openObserver("webshell", session, 0);
        String turn = driver.submit(session, "EXT_HOLD");
        driver.waitFor(() -> assertThat(httpHoldRevisions)
                .as("streamable-http revision 1 parked the held call")
                .containsExactly(1));
        cutPublic.awaitFrameType("item.tool_call.updated");
        cutWebShell.awaitFrameType("item.tool_call.updated");
        cutPublic.abort();
        cutWebShell.abort();

        JsonNode configured = harness("POST", "/session/" + session
                + "/mcp/configurations", Map.of(
                        "operationId", UUID.randomUUID().toString(),
                        "expectedRevision", 1,
                        "server", Map.of("serverId", HTTP_SERVER,
                                "serverRevision", 2, "definitionDigest",
                                DigestUtils.sha256Hex(httpMcpDigest + 2))),
                session, 202);
        assertThat(configured.path("state").asText()).isEqualTo("settled");
        assertThat(httpDeletes)
                .as("revision 1 session is retiring, not terminated, while"
                        + " its call holds")
                .isEmpty();
        List<JsonNode> records = configurations(session);
        assertThat(records.stream().map(record -> record.path("configRevision")
                .asInt() + "/" + record.path("serverRevision").asInt() + "/"
                + record.at("/run/state").asText()).toList())
                .containsExactly("1/1/settled", "2/2/settled");
        assertThat(records.getLast().path("connectionGeneration").asLong())
                .isGreaterThan(records.getFirst().path("connectionGeneration")
                        .asLong());
        assertThat(driver.api("GET", "/v1/agents/sessions/" + session
                + "/mcp-catalog", null, null, 200)
                .at("/servers/0/server_revision").asInt())
                .isEqualTo(2);
        assertThat(httpEffects).isEmpty();

        release();
        driver.awaitCompleted(session, turn);
        Observer resumedPublic = driver.openObserver("public", session,
                cutPublic.lastSequence());
        Observer resumedWebShell = driver.openObserver("webshell", session,
                cutWebShell.lastSequence());
        assertOneToolResult(resumedPublic.continueFrom(cutPublic, session));
        assertOneToolResult(resumedWebShell.continueFrom(cutWebShell,
                session));
        driver.waitFor(() -> assertThat(httpDeletes)
                .as("revision 1 terminates its HTTP session after drain")
                .containsExactly(1));

        String next = driver.submit(session, REPLACED);
        driver.awaitCompleted(session, next);
        assertThat(httpEffects)
                .containsExactly("EXT_HOLD@http-rev-1",
                        REPLACED + "@http-rev-2");
        assertThat(httpDeletes).containsExactly(1);
        assertThat(evidenceEvents(evidence, "mcp.start"))
                .as("no stdio server process for streamable-http transport")
                .isEmpty();
        assertThat(httpMcpFailure.get()).isNull();
        assertThat(modelFailure.get()).isNull();
    }

    /**
     * FG12e (issue #15750): a Harness SIGKILL and cold reload after a Runtime
     * connection replacement reloads the committed replacement (revision 2),
     * reuses the live connection on the durable worker without reverting to
     * admission revision 1, and serves the post-restart call on revision 2.
     */
    @Test
    @Timeout(240)
    void harnessRestartAfterReplacementReloadsReplacementRevisionOnMySql()
            throws Exception {
        String agent = driver.api("POST", "/v1/agents", definition(1),
                "definition", 202).path("id").asText();
        String session = driver.createSession(agent, "restart-after-replace");
        String turn = driver.submit(session, "EXT_HOLD");
        holdParked();
        long held = evidenceEvents(evidence, "mcp.hold").getFirst()
                .path("pid").asLong();

        JsonNode configured = harness("POST", "/session/" + session
                + "/mcp/configurations", Map.of(
                        "operationId", UUID.randomUUID().toString(),
                        "expectedRevision", 1,
                        "server", Map.of("serverId", "fixture",
                                "serverRevision", 2, "definitionDigest",
                                DigestUtils.sha256Hex(mcpDigest + 2))),
                session, 202);
        assertThat(configured.path("state").asText()).isEqualTo("settled");
        long replacement = evidenceEvents(evidence, "mcp.start").getLast()
                .path("pid").asLong();

        release();
        driver.awaitCompleted(session, turn);
        assertOneEffect();
        driver.waitFor(() -> assertThat(alive(held)).isFalse());
        assertThat(alive(replacement)).isTrue();

        harness.destroyForcibly();
        assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
        startHarness();

        String next = submitAfterRestart(session, REPLACED);
        driver.awaitCompleted(session, next);
        assertThat(driver.api("GET", "/v1/agents/sessions/" + session
                + "/mcp-catalog", null, null, 200)
                .at("/servers/0/server_revision").asInt())
                .as("cold reload preserves committed revision 2")
                .isEqualTo(2);
        List<JsonNode> effects = evidenceEvents(evidence, "mcp.effect");
        assertThat(effects.stream().map(effect -> effect.path("value")
                .asText() + "@" + effect.path("pid").asLong()).toList())
                .as("post-restart call runs on revision 2, never revision 1")
                .containsExactly("EXT_HOLD@" + held,
                        REPLACED + "@" + replacement);
        assertThat(evidenceEvents(evidence, "mcp.start"))
                .as("reloaded Harness reuses live revision 2 connection")
                .hasSize(2);
        assertThat(Files.readAllLines(workspace.resolve("mcp-proof.jsonl")))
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
        HarnessRequestStore.Reply reply = rawHarness(method, path, body,
                session);
        String responseBody = bodyOf(reply);
        assertThat(reply.status()).as("%s %s: %s", method, path, responseBody)
                .isEqualTo(expected);
        return json.readTree(responseBody);
    }

    private HarnessRequestStore.Reply rawHarness(String method, String path,
            Object body, String session) throws Exception {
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
        return reply;
    }

    private static String bodyOf(HarnessRequestStore.Reply reply) {
        return reply.body() == null ? ""
                : new String(reply.body(), StandardCharsets.UTF_8);
    }

    private JsonNode publicApi(String method, String path, Object body,
            String key, Duration timeout, int... expected) throws Exception {
        try (HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(3)).build()) {
            var request = HttpRequest.newBuilder(URI.create(
                    "http://127.0.0.1:" + port + path))
                    .timeout(timeout)
                    .header("X-Qwen-Tenant-Id", tenant)
                    .header("X-Qwen-Actor-Id", "actor")
                    .header("Content-Type", "application/json")
                    .method(method, body == null
                            ? HttpRequest.BodyPublishers.noBody()
                            : HttpRequest.BodyPublishers.ofString(
                                    json.writeValueAsString(body)));
            if (key != null) {
                request.header("Idempotency-Key", key);
            }
            HttpResponse<String> response = client.send(request.build(),
                    HttpResponse.BodyHandlers.ofString());
            assertThat(response.statusCode())
                    .as("%s %s: %s", method, path, response.body())
                    .isIn(java.util.Arrays.stream(expected).boxed().toList());
            return json.readTree(response.body());
        }
    }

    private String submitAfterRestart(String session, String prompt)
            throws Exception {
        Map<String, Object> payload = Map.of(
                "type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", prompt)));
        for (int attempt = 0; attempt < 60; attempt++) {
            try (HttpClient client = HttpClient.newBuilder()
                    .connectTimeout(Duration.ofSeconds(3)).build()) {
                var request = HttpRequest.newBuilder(URI.create(
                        "http://127.0.0.1:" + port + "/v1/agents/sessions/"
                                + session + "/events"))
                        .timeout(Duration.ofSeconds(30))
                        .header("X-Qwen-Tenant-Id", tenant)
                        .header("X-Qwen-Actor-Id", "actor")
                        .header("Content-Type", "application/json")
                        .header("Idempotency-Key", prompt)
                        .POST(HttpRequest.BodyPublishers.ofString(
                                json.writeValueAsString(payload)))
                        .build();
                HttpResponse<String> response = client.send(request,
                        HttpResponse.BodyHandlers.ofString());
                if (response.statusCode() == 202) {
                    return json.readTree(response.body()).path("turn_id")
                            .asText();
                }
                assertThat(response.statusCode())
                        .as("restart submit retry %d: %s", attempt,
                                response.body())
                        .isIn(409, 503);
            }
            Thread.sleep(500);
        }
        throw new AssertionError("post-restart submit never reached 202");
    }

    private OperationRecord admitClose(String session) throws Exception {
        var transactions = new TransactionTemplate(driver.spring().getBean(
                PlatformTransactionManager.class));
        var store = driver.spring().getBean(ManagedAgentStore.class);
        String key = "close-" + UUID.randomUUID();
        RuntimeException last = null;
        for (int attempt = 0; attempt < 60; attempt++) {
            try {
                return HostedGateTestSupport.admitAndClaimClose(transactions,
                        store, tenant, session, key, "fg12e-close");
            } catch (RuntimeException failure) {
                last = failure;
                String message = String.valueOf(failure.getMessage());
                if (!message.contains("turn_active")
                        && !message.contains("journal_unverified")) {
                    throw failure;
                }
                Thread.sleep(500);
            }
        }
        throw new AssertionError("close admission never became idle", last);
    }

    private Map<String, Object> lifecycleBody(String session,
            String operationId, long claimGeneration, String phase) {
        return Map.of(
                "protocolVersion", 2,
                "phase", phase,
                "kind", "close",
                "toolProfile", PROFILE,
                "sessionKey", Map.of("tenantId", tenant,
                        "workspaceId", "workspace",
                        "sessionId", session),
                "authority", Map.of("operationId", operationId,
                        "claimGeneration", claimGeneration));
    }

    private JsonNode driveLifecycle(String session, String operationId,
            long claimGeneration, String phase) throws Exception {
        return harness("POST", "/session/" + session + "/lifecycle",
                lifecycleBody(session, operationId, claimGeneration, phase),
                session, 200);
    }

    private int storageHolders(String session) {
        Integer count = driver.jdbc().queryForObject(
                "SELECT COUNT(*) FROM ma_runtime_session s JOIN"
                        + " ma_runtime_binding b ON s.binding_id = b.binding_id"
                        + " AND s.runtime_generation = b.runtime_generation"
                        + " WHERE s.tenant_id = ? AND b.tenant_id = ? AND"
                        + " s.harness_session_id = ? AND"
                        + " s.execution_storage_id IS NOT NULL",
                Integer.class, tenant, tenant, session);
        return count == null ? 0 : count;
    }

    private List<String> runtimeSessionStates(String session) {
        return driver.jdbc().queryForList(
                "SELECT session_state FROM ma_runtime_session"
                        + " WHERE tenant_id = ? AND harness_session_id = ?"
                        + " ORDER BY runtime_session_id", String.class,
                tenant, session);
    }

    private void httpMcpReply(HttpExchange exchange, int revision)
            throws IOException {
        try {
            String method = exchange.getRequestMethod();
            if ("DELETE".equals(method)) {
                httpDeletes.add(revision);
                exchange.sendResponseHeaders(200, -1);
                return;
            }
            if (!"POST".equals(method)) {
                exchange.sendResponseHeaders(405, -1);
                return;
            }
            JsonNode request = json.readTree(exchange.getRequestBody());
            JsonNode id = request.get("id");
            if (id == null || id.isNull()) {
                exchange.sendResponseHeaders(202, -1);
                return;
            }
            String rpcMethod = request.path("method").asText();
            Object result;
            switch (rpcMethod) {
                case "initialize":
                    result = Map.of(
                            "protocolVersion", request.at(
                                    "/params/protocolVersion").asText(
                                            "2024-11-05"),
                            "capabilities", Map.of("tools", Map.of()),
                            "serverInfo", Map.of("name", "http-extension-proof",
                                    "version", Integer.toString(revision)));
                    break;
                case "tools/list":
                    result = Map.of("tools", List.of(Map.of(
                            "name", "append",
                            "description",
                            "Append a durable process acceptance proof.",
                            "inputSchema", Map.of(
                                    "type", "object",
                                    "properties", Map.of("value",
                                            Map.of("type", "string")),
                                    "required", List.of("value"),
                                    "additionalProperties", false))));
                    break;
                case "resources/list":
                    result = Map.of("resources", List.of());
                    break;
                case "prompts/list":
                    result = Map.of("prompts", List.of());
                    break;
                case "tools/call": {
                    String value = request.at("/params/arguments/value")
                            .asText();
                    if ("EXT_HOLD".equals(value)) {
                        httpHoldRevisions.add(revision);
                        long deadline = System.nanoTime()
                                + Duration.ofSeconds(120).toNanos();
                        while (!Files.exists(workspace.resolve(
                                "EXT_HOLD.release"))
                                && System.nanoTime() < deadline) {
                            Thread.sleep(25);
                        }
                        assertThat(Files.exists(workspace.resolve(
                                "EXT_HOLD.release")))
                                .as("EXT_HOLD release marker for HTTP rev %d",
                                        revision)
                                .isTrue();
                    }
                    httpEffects.add(value + "@http-rev-" + revision);
                    result = Map.of("content", List.of(Map.of("type", "text",
                            "text", "EXT_MCP_" + revision + "_" + value)));
                    break;
                }
                case "ping":
                    result = Map.of();
                    break;
                default: {
                    byte[] err = json.writeValueAsBytes(Map.of(
                            "jsonrpc", "2.0",
                            "id", id,
                            "error", Map.of("code", -32601,
                                    "message", "Method not found")));
                    exchange.getResponseHeaders().set("Content-Type",
                            "application/json");
                    exchange.getResponseHeaders().set("Mcp-Session-Id",
                            "http-mcp-rev-" + revision);
                    exchange.sendResponseHeaders(200, err.length);
                    exchange.getResponseBody().write(err);
                    return;
                }
            }
            byte[] response = json.writeValueAsBytes(Map.of(
                    "jsonrpc", "2.0",
                    "id", id,
                    "result", result));
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.getResponseHeaders().set("Mcp-Session-Id",
                    "http-mcp-rev-" + revision);
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } catch (Exception | AssertionError failure) {
            httpMcpFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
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
        return definition("fixture", mcpDigest, revision);
    }

    private Map<String, Object> definition(String serverId, String digestBase,
            int revision) {
        return Map.of("model", Map.of(), "instructions",
                "Call the published MCP proof tool.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile",
                        PROFILE)),
                "permission_policy", Map.of("approval_mode", "yolo"),
                "mcp_servers", List.of(Map.of("server_id", serverId,
                        "server_revision", revision, "definition_digest",
                        DigestUtils.sha256Hex(digestBase + revision))));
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
        if (caseExecutor != null) {
            caseExecutor.shutdownNow();
        }
        driver.stop(Path.of("target/fg12-cases", "fg12f", tenant), List.of(),
                model, modelExecutor, harness);
        if (httpMcp != null) {
            httpMcp.stop(0);
        }
        if (httpMcpExecutor != null) {
            httpMcpExecutor.shutdownNow();
            httpMcpExecutor.close();
        }
        if (caseExecutor != null) {
            caseExecutor.close();
        }
    }
}
