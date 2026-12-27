package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.FaultingExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedTaskEventStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.StoreFaultGate;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;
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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

// FG12f (issues #14054/#14447): result and catalog delivery on the Hosted
// MCP path. A settled result must replay from the committed record without
// a second Runtime call, an oversized result must settle at the output
// limit without leaving a hold, a catalog change announced while a call is
// in flight must not resend that call, and a late conclusive reply after an
// unknown outcome must settle from the receipt rather than call again. The
// fixture counts physical
// effects; the Broker-proxy wire counts controls.
// Real packaged Harness, durable worker, real stdio MCP server on MySQL.
class HostedMcpResultDeliveryIT {
    private static final String PROFILE = "hosted-workspace-mcp/1";
    private static final String TOKEN = "extension-process-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3)).build();
    private final String tenant = UUID.randomUUID().toString();
    private final List<ProxyCall> proxyCalls =
            java.util.Collections.synchronizedList(new java.util.ArrayList<>());
    private final List<Map<String, Object>> wire = new CopyOnWriteArrayList<>();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private Path cli;
    private Path workspace;
    private Path evidence;
    private String node;
    private String mcpDigest;
    private int port;
    private int harnessPort;
    private int brokerPort;
    private int brokerProxyPort;
    private String bootId;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private HttpServer brokerProxy;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private ManagedAgentStore store;
    private Process harness;

    @Test
    @Timeout(300)
    void committedResultReplaysWithoutTouchingTheRuntimeOnMySql()
            throws Exception {
        boot();
        SessionRef session = createSession();
        baseline(session);
        proxyCalls.clear();
        wire.clear();
        String operation = uuid();
        Map<String, Object> request = Map.of("operationId", operation,
                "serverId", "fixture", "request", Map.of("kind",
                        "resource_read", "uri", "ext://proof"));
        JsonNode first = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", request, session, 202);
        assertThat(first.path("state").asText()).isEqualTo("settled");
        assertThat(controls("mcp-invoke")).hasSize(1);
        JsonNode committed = operations(session.id()).getLast();
        assertThat(committed.path("resultRef").isNull()).isFalse();
        JsonNode stored = published(session.id(), committed.path("resultRef"));
        int invokes = controls("mcp-invoke").size();
        int exchanges = wire.size();

        JsonNode replay = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", request, session, 202);

        assertThat(replay.path("state").asText()).isEqualTo("settled");
        assertThat(replay.path("response")).isEqualTo(stored.path("response"));
        assertThat(controls("mcp-invoke"))
                .as("a settled id replays from the committed record")
                .hasSize(invokes);
        assertThat(wire).as("no Broker exchange for the replay")
                .hasSize(exchanges);
        assertThat(operations(session.id())).hasSize(1);
        assertThat(operations(session.id()).getLast().path("resultRef")
                .toString()).isEqualTo(committed.path("resultRef").toString());
    }

    @Test
    @Timeout(300)
    void oversizedResultSettlesAtTheOutputLimitWithoutAHoldOnMySql()
            throws Exception {
        boot();
        SessionRef session = createSession();
        baseline(session);
        proxyCalls.clear();
        wire.clear();
        JsonNode answer = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", Map.of("operationId", uuid(),
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://big")),
                session, 202);
        assertThat(answer.at("/error/code").asText())
                .isEqualTo("managed_mcp_output_limit");
        assertThat(operations(session.id()).getLast().at("/run/state").asText())
                .isEqualTo("failed");
        assertThat(operations(session.id()).getLast()
                .at("/run/execution").asText())
                .isEqualTo("settled");
        assertThat(effects("resource_read")).containsExactly("ext://big");
        assertThat(operations(session.id())).hasSize(1);
        int invokes = controls("mcp-invoke").size();
        harnessRequest("DELETE", "/session/" + session.id(), null,
                session.clientId(), 204);
        assertThat(configuration(session.id()).path("releaseState").asText())
                .isEqualTo("released");
        assertThat(controls("mcp-invoke"))
                .as("the oversized result leaves no call to resume")
                .hasSize(invokes);
    }

    @Test
    @Timeout(300)
    void listChangeDuringTheCallDoesNotResendItOnMySql() throws Exception {
        boot();
        SessionRef session = createSession();
        baseline(session);
        proxyCalls.clear();
        wire.clear();
        int catalog = configuration(session.id()).path("catalogRevision")
                .asInt();
        long discoversBefore = fixtureEvents("mcp.request").stream()
                .filter(event -> "tools/list".equals(
                        event.path("method").asText()))
                .count();
        JsonNode answer = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", Map.of("operationId", uuid(),
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://notify")),
                session, 202);
        assertThat(answer.path("state").asText()).isEqualTo("settled");
        assertThat(answer.at("/response/contents/0/text").asText())
                .isEqualTo("EXT_RESOURCE_1");
        assertThat(controls("mcp-invoke"))
                .as("the in-flight call is never resent")
                .hasSize(1);
        assertThat(effects("resource_read")).containsExactly("ext://notify");
        assertThat(operations(session.id()).getLast().path("catalogRevision")
                .asInt()).as("the call keeps the catalog it started on")
                .isEqualTo(catalog);
        // The next operation reads through the session's refreshed catalog, so
        // its committed revision proves the notification was processed rather
        // than merely ignored.
        JsonNode follower = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", Map.of("operationId", uuid(),
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://proof")),
                session, 202);
        assertThat(follower.path("state").asText()).isEqualTo("settled");
        long discoversAfter = fixtureEvents("mcp.request").stream()
                .filter(event -> "tools/list".equals(
                        event.path("method").asText()))
                .count();
        assertThat(discoversAfter).as("the notification forced a re-discovery")
                .isGreaterThan(discoversBefore);
    }

    @Test
    @Timeout(300)
    void lateConclusiveReplySettlesTheUnknownOperationOnceOnMySql()
            throws Exception {
        boot();
        SessionRef session = createSession();
        baseline(session);
        proxyCalls.clear();
        wire.clear();
        String operation = uuid();
        JsonNode answer = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", Map.of("operationId", operation,
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://late")),
                session, 202);
        assertThat(answer.path("state").asText())
                .as("the unparseable answer leaves the operation unknown")
                .isEqualTo("outcome_unknown");
        JsonNode settled = null;
        for (int attempt = 0; attempt < 40; attempt++) {
            JsonNode view = privateRequest("GET", "/session/" + session.id()
                    + "/mcp/operations/" + operation, null, session, 200);
            if ("settled".equals(view.path("state").asText())) {
                settled = view;
                break;
            }
            Thread.sleep(100);
        }
        assertThat(settled).as("the late reply settles the original")
                .isNotNull();
        assertThat(settled.at("/response/contents/0/text").asText())
                .isEqualTo("EXT_RESOURCE_1");
        assertThat(effects("resource_read")).containsExactly("ext://late");
        assertThat(controls("mcp-invoke"))
                .as("the late reply is not a second invoke")
                .hasSize(1);
        assertThat(operations(session.id())).hasSize(1);
        assertThat(operations(session.id()).getLast().at("/run/state").asText())
                .as("the committed record settles")
                .isEqualTo("settled");
    }

    @Test
    @Timeout(300)
    void committedResultReplaysWhileBrokerAndRuntimeAreUnavailableOnMySql()
            throws Exception {
        boot();
        SessionRef session = createSession();
        baseline(session);
        proxyCalls.clear();
        wire.clear();
        String operation = uuid();
        Map<String, Object> request = Map.of("operationId", operation,
                "serverId", "fixture", "request", Map.of("kind",
                        "resource_read", "uri", "ext://proof"));
        JsonNode first = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", request, session, 202);
        assertThat(first.path("state").asText()).isEqualTo("settled");
        assertThat(controls("mcp-invoke")).hasSize(1);
        assertThat(effects("resource_read")).containsExactly("ext://proof");
        JsonNode committed = operations(session.id()).getLast();
        assertThat(committed.path("resultRef").isNull()).isFalse();
        JsonNode stored = published(session.id(), committed.path("resultRef"));
        int invokes = controls("mcp-invoke").size();
        int exchanges = wire.size();

        // Take both the Runtime (durable worker + stdio MCP server) and the
        // Broker endpoint offline before replaying; Session Store stays up to
        // serve committed resource reads.
        stopRuntimeProcesses();
        brokerProxy.stop(0);
        brokerProxy = null;
        assertBrokerEndpointDown();

        JsonNode liveReplay = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", request, session, 202);
        assertThat(liveReplay.path("state").asText()).isEqualTo("settled");
        assertThat(liveReplay.path("response"))
                .isEqualTo(stored.path("response"));
        JsonNode liveStatus = privateRequest("GET", "/session/" + session.id()
                + "/mcp/operations/" + operation, null, session, 200);
        assertThat(liveStatus.path("state").asText()).isEqualTo("settled");
        assertThat(liveStatus.path("response"))
                .isEqualTo(stored.path("response"));

        // Reload a cold Harness while both Broker and Runtime remain down so
        // the replay must hydrate from the durable record and resource store.
        killHarness();
        SessionRef reloaded = reload(session);
        JsonNode coldReplay = privateRequest("POST", "/session/" + session.id()
                + "/mcp/operations", request, reloaded, 202);
        assertThat(coldReplay.path("state").asText()).isEqualTo("settled");
        assertThat(coldReplay.path("response"))
                .isEqualTo(stored.path("response"));
        JsonNode coldStatus = privateRequest("GET", "/session/" + session.id()
                + "/mcp/operations/" + operation, null, reloaded, 200);
        assertThat(coldStatus.path("state").asText()).isEqualTo("settled");
        assertThat(coldStatus.path("response"))
                .isEqualTo(stored.path("response"));

        assertThat(controls("mcp-invoke"))
                .as("no second invoke when replaying with Broker/Runtime down")
                .hasSize(invokes);
        assertThat(wire).as("no Broker exchange during offline replay")
                .hasSize(exchanges);
        assertThat(effects("resource_read")).containsExactly("ext://proof");
        assertThat(operations(session.id())).hasSize(1);
        assertThat(operations(session.id()).getLast().path("resultRef")
                .toString()).isEqualTo(committed.path("resultRef").toString());
    }

    @Test
    @Timeout(300)
    void uncommittedCatalogIsWithheldUntilCommittedOnMySql() throws Exception {
        boot();
        SessionRef session = createSession();
        StoreFaultGate.INSTANCE.arm(StoreFaultGate.Phase.CONFIGURE_SETTLED,
                null);
        HttpResponse<String> refusedPrompt = rawPrompt(session,
                "FG12_TOOL_UNCOMMITTED");
        assertThat(refusedPrompt.statusCode())
                .as("prompt admission fails when catalog commit is rejected: %s",
                        refusedPrompt.body())
                .isEqualTo(503);
        assertThat(json.readTree(refusedPrompt.body()).path("code").asText())
                .isEqualTo("hosted_prompt_admission_failed");
        assertThat(StoreFaultGate.INSTANCE.attempts())
                .as("the store rejected the settled catalog commit")
                .isPositive();
        assertThat(harnessRequest("GET", "/session/" + session.id() + "/status",
                null, session.clientId(), 200)
                        .path("hasActivePrompt").asBoolean()).isFalse();

        // Prove the Runtime actually discovered and returned a live catalog,
        // while the rejected store transaction rolled back its commit.
        assertThat(controls("mcp-configure")).hasSize(1);
        assertThat(fixtureEvents("mcp.start")).hasSize(1);
        assertThat(wire).anySatisfy(entry -> {
            assertThat(entry.get("status")).isEqualTo(200);
            JsonNode answer = (JsonNode) entry.get("answer");
            assertThat(answer.at("/result/state").asText())
                    .isEqualTo("settled");
            assertThat(answer.at("/result/catalog/tools")).isNotEmpty();
        });
        JsonNode uncommitted = configuration(session.id());
        assertThat(uncommitted.path("run").path("state").asText())
                .as("rejected catalog commit never settles the configuration")
                .isEqualTo("running");
        assertThat(uncommitted.path("run").path("execution").asText())
                .isEqualTo("dispatch_started");
        assertThat(uncommitted.path("catalogRef").isNull())
                .as("rejected catalog commit leaves catalogRef null")
                .isTrue();
        assertThat(uncommitted.path("catalogRevision").isNull()).isTrue();
        assertThat(publishedCatalogs(session.id()))
                .as("staged catalog resource rolls back with the transaction")
                .isZero();

        // The Harness must withhold the uncommitted catalog on its catalog
        // surface, never advertise its tools to the model, and refuse raw
        // operations against it.
        JsonNode catalogsBefore = privateRequest("GET", "/session/"
                + session.id() + "/mcp-catalog", null, session, 200);
        assertThat(catalogsBefore.path("catalogs"))
                .as("uncommitted catalog must be withheld from /mcp-catalog")
                .isEmpty();
        assertThat(modelRequests).allSatisfy(request -> {
            for (JsonNode tool : request.path("tools")) {
                assertThat(tool.at("/function/name").asText())
                        .as("uncommitted MCP tool must not reach the model")
                        .doesNotStartWith("mcp_");
            }
        });
        HttpResponse<String> refusedOp = rawRequest("POST", "/session/"
                + session.id() + "/mcp/operations",
                json.writeValueAsString(Map.of("operationId", uuid(),
                        "serverId", "fixture", "request", Map.of("kind",
                                "resource_read", "uri", "ext://proof"))),
                session.clientId());
        assertThat(refusedOp.statusCode())
                .as("raw operation against uncommitted catalog: %s",
                        refusedOp.body())
                .isIn(409, 503);
        assertThat(controls("mcp-invoke")).isEmpty();
        assertThat(effects("resource_read")).isEmpty();
        assertThat(effects("tool_call")).isEmpty();

        // Clear the store fault and reload a replacement Harness: recovery
        // looks up the original configurationId without a second configure,
        // commits the catalog, and only then exposes it.
        StoreFaultGate.INSTANCE.clear();
        killHarness();
        SessionRef reloaded = reload(session);
        submitPrompt(reloaded, "FG12_TOOL_COMMITTED");
        waitFor(() -> assertThat(configuration(session.id()).path("run")
                .path("state").asText()).isEqualTo("settled"));
        waitFor(() -> assertThat(harnessRequest("GET", "/session/"
                + session.id() + "/status", null, reloaded.clientId(), 200)
                        .path("hasActivePrompt").asBoolean()).isFalse());

        JsonNode committed = configuration(session.id());
        assertThat(committed.path("configurationId").asText())
                .isEqualTo(uncommitted.path("configurationId").asText());
        assertThat(committed.path("catalogRef").isNull()).isFalse();
        assertThat(publishedCatalogs(session.id())).isEqualTo(1);
        assertThat(controls("mcp-configure"))
                .as("recovery settles via mcp-status without reconfiguring")
                .hasSize(1);
        assertThat(fixtureEvents("mcp.start")).hasSize(1);
        JsonNode catalogsAfter = privateRequest("GET", "/session/"
                + session.id() + "/mcp-catalog", null, reloaded, 200);
        assertThat(catalogsAfter.path("catalogs")).hasSize(1);
        assertThat(catalogsAfter.at("/catalogs/0/serverId").asText())
                .isEqualTo("fixture");
        assertThat(catalogsAfter.at("/catalogs/0/catalogRevision").asInt())
                .isEqualTo(committed.path("catalogRevision").asInt());
        assertThat(effects("tool_call"))
                .as("committed catalog enables the model tool call once")
                .containsExactly("FG12_TOOL_COMMITTED");
    }

    private Map<String, Object> mcpPin(int revision) {
        return Map.of("serverId", "fixture", "serverRevision", revision,
                "definitionDigest", DigestUtils.sha256Hex(mcpDigest + revision));
    }

    private void baseline(SessionRef session) throws Exception {
        submitPrompt(session, "FG12_BASE");
        waitFor(() -> assertThat(HostedGateTestSupport.extensionRecords(jdbc,
                tenant, session.id(), "mcp_configuration")).hasSize(1));
        waitFor(() -> assertThat(harnessRequest("GET", "/session/"
                + session.id() + "/status", null, session.clientId(), 200)
                        .path("hasActivePrompt").asBoolean()).isFalse());
    }

    private void submitPrompt(SessionRef session, String text)
            throws Exception {
        HttpResponse<String> response = rawPrompt(session, text);
        assertThat(response.statusCode())
                .as("POST /session/%s/prompt: %s", session.id(),
                        response.body())
                .isEqualTo(202);
    }

    private HttpResponse<String> rawPrompt(SessionRef session, String text)
            throws Exception {
        List<Map<String, Object>> prompt = List.of(
                Map.of("type", "text", "text", text));
        String payload = json.writeValueAsString(prompt);
        return rawRequest("POST", "/session/" + session.id() + "/prompt",
                json.writeValueAsString(Map.of("promptId", uuid(), "prompt",
                        prompt, "payloadDigest",
                        "sha256:" + DigestUtils.sha256Hex(payload))),
                session.clientId());
    }

    private int publishedCatalogs(String session) {
        Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM"
                + " ma_resource WHERE tenant_id = ? AND session_id = ? AND"
                + " kind = 'managed-mcp-catalog'", Integer.class, tenant,
                session);
        return count == null ? 0 : count;
    }

    private void stopRuntimeProcesses() throws Exception {
        HostedDurableWorkers.stop(temporary.resolve("broker"), json);
        for (JsonNode event : fixtureEvents("mcp.start")) {
            ProcessHandle.of(event.path("pid").asLong())
                    .filter(handle -> handle.info().commandLine()
                            .map(command -> command.contains("mcp-fault.mjs"))
                            .orElse(false))
                    .ifPresent(handle -> {
                        handle.destroyForcibly();
                        try {
                            handle.onExit().get(10, TimeUnit.SECONDS);
                        } catch (Exception error) {
                            throw new IllegalStateException(error);
                        }
                        assertThat(handle.isAlive())
                                .as("stdio MCP fixture must exit")
                                .isFalse();
                    });
        }
    }

    private void assertBrokerEndpointDown() {
        try (Socket probe = new Socket()) {
            probe.connect(new InetSocketAddress("127.0.0.1", brokerProxyPort),
                    1_000);
            throw new AssertionError(
                    "Broker proxy port must refuse connections after stop");
        } catch (IOException expected) {
            assertThat(expected).isNotNull();
        }
    }

    private void killHarness() throws Exception {
        Process dead = harness;
        dead.destroyForcibly();
        assertThat(dead.waitFor(10, TimeUnit.SECONDS))
                .as("the Harness must die before the replacement starts")
                .isTrue();
    }

    private JsonNode configuration(String session) {
        List<JsonNode> records = HostedGateTestSupport.extensionRecords(jdbc,
                tenant, session, "mcp_configuration");
        assertThat(records).isNotEmpty();
        return records.getLast();
    }

    private List<JsonNode> operations(String session) {
        return HostedGateTestSupport.extensionRecords(jdbc, tenant, session,
                "mcp_operation");
    }

    private List<JsonNode> fixtureEvents(String kind) {
        if (evidence == null || !Files.exists(evidence)) {
            return List.of();
        }
        try {
            return Files.readAllLines(evidence).stream().map(line -> {
                try {
                    return json.readTree(line);
                } catch (IOException error) {
                    throw new IllegalStateException(error);
                }
            }).filter(event -> kind.equals(event.path("event").asText()))
                    .toList();
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    private JsonNode published(String session, JsonNode ref) {
        String scope = ManagedSessionStore.sessionScopeKey(tenant, session);
        String body = jdbc.queryForObject(
                "SELECT CONVERT(inline_bytes USING utf8mb4) FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?"
                        + " AND tenant_id = ? AND session_id = ?",
                String.class, tenant, session, ref.path("resourceId").asText(), tenant,
                session);
        assertThat(body).as("published response body").isNotBlank();
        try {
            return json.readTree(body);
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    private List<String> effects(String kind) {
        if (!Files.exists(evidence)) {
            return List.of();
        }
        try {
            return Files.readAllLines(evidence).stream()
                    .map(line -> {
                        try {
                            return json.readTree(line);
                        } catch (IOException error) {
                            throw new IllegalStateException(error);
                        }
                    })
                    .filter(event -> "mcp.effect"
                            .equals(event.path("event").asText()))
                    .filter(event -> kind.equals(event.path("kind").asText()))
                    .map(event -> event.path("value").asText())
                    .toList();
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    private List<ProxyCall> controls(String kind) {
        return proxyCalls.stream().filter(call -> kind.equals(call.kind()))
                .toList();
    }

    private String uuid() {
        return UUID.randomUUID().toString();
    }

    private record SessionRef(String id, String clientId) {
    }

    private SessionRef createSession() throws Exception {
        String key = uuid();
        String session = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor")
                .idempotencyKey("create-" + key)
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "child"))
                .build()).sessionId();
        Map<String, Object> store = storeDescriptor();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("sessionId", session);
        body.put("sessionScope", "thread");
        body.put("toolProfile", PROFILE);
        body.put("approvalMode", "yolo");
        body.put("mcpServers", List.of(mcpPin(1)));
        body.put("managedSessionStore", store);
        JsonNode created = harnessRequest("POST", "/session", body, null, 200);
        assertThat(created.path("sessionId").asText()).isEqualTo(session);
        String clientId = created.path("clientId").asText();
        assertThat(clientId).isNotBlank();
        return new SessionRef(session, clientId);
    }

    private Map<String, Object> storeDescriptor() {
        Map<String, Object> descriptor = new LinkedHashMap<>();
        descriptor.put("baseUrl", "http://127.0.0.1:" + port);
        descriptor.put("tenantId", tenant);
        descriptor.put("workspaceId", "workspace");
        descriptor.put("writerId", bootId);
        descriptor.put("leaseDurationMs", 3_000);
        return descriptor;
    }

    private SessionRef reload(SessionRef session) throws Exception {
        startHarness();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("sessionScope", "thread");
        body.put("toolProfile", PROFILE);
        body.put("approvalMode", "yolo");
        body.put("mcpServers", List.of(mcpPin(1)));
        body.put("managedSessionStore", storeDescriptor());
        String payload = json.writeValueAsString(body);
        JsonNode loaded = null;
        for (int attempt = 0; attempt < 60 && loaded == null; attempt++) {
            HttpResponse<String> response = rawRequest("POST",
                    "/session/" + session.id() + "/load", payload, null);
            if (response.statusCode() == 200) {
                loaded = json.readTree(response.body());
                break;
            }
            assertThat(response.statusCode()).as("load: %s",
                    response.body()).isEqualTo(409);
            JsonNode refusal = json.readTree(response.body());
            assertThat(refusal.path("error").asText(
                    refusal.path("code").asText()))
                    .as("only the dead writer lease is retryable: %s",
                            response.body())
                    .isEqualTo("managed_session_writer_conflict");
            Thread.sleep(1_000);
        }
        assertThat(loaded).as("the replacement Harness must load the Session")
                .isNotNull();
        String clientId = loaded.path("clientId").asText("");
        return new SessionRef(session.id(), clientId.isBlank()
                ? session.clientId() : clientId);
    }

    private HttpResponse<String> rawRequest(String method, String path,
            String payload, String clientId) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(
                "http://127.0.0.1:" + harnessPort + path))
                .timeout(Duration.ofSeconds(30))
                .header("Authorization", "Bearer " + TOKEN)
                .header("X-Qwen-Harness-Protocol-Version", "1")
                .header("X-Qwen-Harness-Boot-Id", bootId)
                .header("Content-Type", "application/json")
                .method(method, payload == null
                        ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(payload));
        if (clientId != null) {
            builder.header("X-Qwen-Client-Id", clientId);
        }
        return http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    private JsonNode privateRequest(String method, String path, Object body,
            SessionRef session, int expected) throws Exception {
        return harnessRequest(method, path, body, session.clientId(), expected);
    }

    private JsonNode harnessRequest(String method, String path, Object body,
            String clientId, int expected) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(
                "http://127.0.0.1:" + harnessPort + path))
                .timeout(Duration.ofSeconds(30))
                .header("Authorization", "Bearer " + TOKEN)
                .header("X-Qwen-Harness-Protocol-Version", "1")
                .header("X-Qwen-Harness-Boot-Id", bootId)
                .header("Content-Type", "application/json")
                .method(method, body == null
                        ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers
                                .ofString(json.writeValueAsString(body)));
        if (clientId != null) {
            builder.header("X-Qwen-Client-Id", clientId);
        }
        HttpResponse<String> response = http.send(builder.build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s: %s", method, path,
                response.body()).isEqualTo(expected);
        return response.body().isEmpty() ? json.createObjectNode()
                : json.readTree(response.body());
    }

    private void boot() throws Exception {
        StoreFaultGate.INSTANCE.clear();
        assertThat(System.getProperty("mysql.url"))
                .as("FG12 requires a disposable MySQL")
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
        Path program = temporary.resolve("mcp-fault.mjs");
        try (var resource = getClass().getResourceAsStream(
                "/hosted-mcp-fault-process.mjs")) {
            assertThat(resource).isNotNull();
            Files.copy(resource, program);
        }
        mcpDigest = DigestUtils.sha256Hex("mcp:" + Files.readString(program));
        List<Map<String, Object>> servers = new java.util.ArrayList<>();
        for (int revision = 1; revision <= 2; revision++) {
            servers.add(Map.of("tenantId", tenant, "workspaceId",
                    "workspace", "serverId", "fixture", "serverRevision",
                    revision, "definitionDigest",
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
        harnessPort = reservePort();
        brokerPort = port;
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        startSpring();
        startBrokerProxy();
        startHarness();
    }

    private void startSpring() {
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class,
                StoreFaultConfiguration.class)
                .run("--server.address=127.0.0.1", "--server.port=" + port,
                        "--spring.datasource.url="
                                + System.getProperty("mysql.url"),
                        "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                        "--spring.datasource.username="
                                + System.getProperty("mysql.user"),
                        "--spring.datasource.password="
                                + System.getProperty("mysql.password", ""),
                        "--qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
                        "--qwen.managed-agent.definition-tool-profiles="
                                + PROFILE,
                        "--qwen.managed-agent.session-store.enabled=true",
                        "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:"
                                + port,
                        "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                        "--qwen.managed-agent.session-store.writer-lease-duration=3s",
                        "--qwen.managed-agent.harness.enabled=false",
                        "--qwen.managed-agent.harness.capability-digest="
                                + CAPABILITY,
                        "--qwen.managed-agent.runtime-broker.enabled=true",
                        "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                        "--qwen.managed-agent.runtime-broker.durable-local-process=true",
                        "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                        "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=true",
                        "--qwen.managed-agent.runtime-broker.workspace-cwd="
                                + temporary.resolve("decoy"),
                        "--qwen.managed-agent.runtime-broker.state-directory="
                                + temporary.resolve("broker"),
                        "--qwen.managed-agent.runtime-broker.credential-key-id=loss",
                        "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                        "--qwen.managed-agent.runtime-broker.node-executable="
                                + node,
                        "--qwen.managed-agent.runtime-broker.worker-entry="
                                + temporary.resolve("worker.mjs"),
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id="
                                + tenant,
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage",
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root="
                                + workspace.getParent());
        jdbc = spring.getBean(JdbcTemplate.class);
        store = spring.getBean(ManagedAgentStore.class);
        WorkspaceStorageGuard guard = spring
                .getBean(WorkspaceStorageGuard.class);
        guard.register(tenant, "storage", UUID.randomUUID().toString());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                + " workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES (?, 'workspace',"
                + " 1, 'storage', 'Loss', ?, ?, 'ACTIVE')", tenant,
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                + " workspace_id, actor_id, role) VALUES (?, 'workspace',"
                + " ?, 'OPERATOR')", tenant,
                "actor".getBytes(StandardCharsets.UTF_8));
    }

    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode request = json.readTree(exchange.getRequestBody());
            modelRequests.add(request);
            boolean toolResult = false;
            String toolValue = null;
            for (JsonNode message : request.path("messages")) {
                if ("tool".equals(message.path("role").asText())) {
                    toolResult = true;
                }
                if ("user".equals(message.path("role").asText())) {
                    String text = message.path("content").toString();
                    int marker = text.indexOf("FG12_TOOL");
                    if (marker >= 0) {
                        String tail = text.substring(marker);
                        int end = 0;
                        while (end < tail.length()
                                && (Character.isLetterOrDigit(tail.charAt(end))
                                        || tail.charAt(end) == '_')) {
                            end++;
                        }
                        toolValue = tail.substring(0, end);
                        toolResult = false;
                    }
                }
            }
            String mcpName = null;
            for (JsonNode tool : request.path("tools")) {
                String name = tool.at("/function/name").asText();
                if (name.startsWith("mcp_")) {
                    mcpName = name;
                }
            }
            boolean call = toolValue != null && !toolResult && mcpName != null;
            var chunk = json.createObjectNode().put("id", "fg12f")
                    .put("object", "chat.completion.chunk").put("created", 0)
                    .put("model", "loss-fixture");
            var choice = chunk.putArray("choices").addObject()
                    .put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            if (call) {
                delta.putArray("tool_calls").addObject().put("index", 0)
                        .put("id", "call_fg12_tool").put("type", "function")
                        .putObject("function").put("name", mcpName)
                        .put("arguments", json.writeValueAsString(
                                Map.of("value", toolValue)));
            } else {
                delta.put("content", "FG12_DONE");
            }
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", call ? "tool_calls" : "stop");
            byte[] response = (first + "data: "
                    + json.writeValueAsString(chunk)
                    + "\n\ndata: [DONE]\n\n")
                    .getBytes(StandardCharsets.UTF_8);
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

    private void startBrokerProxy() throws IOException {
        brokerProxy = HttpServer.create(new InetSocketAddress("127.0.0.1", 0),
                0);
        brokerProxy.createContext("/", this::relay);
        brokerProxy.start();
        brokerProxyPort = brokerProxy.getAddress().getPort();
    }

    private void relay(HttpExchange exchange) throws IOException {
        byte[] body = exchange.getRequestBody().readAllBytes();
        String path = exchange.getRequestURI().getPath();
        String query = exchange.getRequestURI().getQuery();
        JsonNode parsed = null;
        if (body.length > 0) {
            try {
                parsed = json.readTree(body);
            } catch (IOException ignored) {
                parsed = null;
            }
        }
        String kind = parsed == null ? null
                : parsed.at("/operation/kind").isTextual()
                        ? parsed.at("/operation/kind").asText()
                        : null;
        String operationId = parsed == null ? null
                : parsed.at("/operation/operationId").isTextual()
                        ? parsed.at("/operation/operationId").asText()
                        : null;
        ProxyCall call = new ProxyCall(exchange.getRequestMethod(), path, kind,
                0, false, operationId);
        int index;
        synchronized (proxyCalls) {
            index = proxyCalls.size();
            proxyCalls.add(call);
        }
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("method", exchange.getRequestMethod());
        entry.put("path", path);
        if (parsed != null) {
            entry.put("request", parsed);
        }
        URI upstream = URI.create("http://127.0.0.1:" + brokerPort + path
                + (query == null ? "" : "?" + query));
        HttpRequest.Builder builder = HttpRequest.newBuilder(upstream)
                .timeout(Duration.ofSeconds(120));
        for (var header : exchange.getRequestHeaders().entrySet()) {
            String name = header.getKey();
            if (List.of("host", "connection", "content-length",
                    "transfer-encoding", "upgrade", "expect", "keep-alive",
                    "proxy-connection").contains(name.toLowerCase(
                            java.util.Locale.ROOT))) {
                continue;
            }
            for (String value : header.getValue()) {
                builder.header(name, value);
            }
        }
        HttpRequest request = builder.method(exchange.getRequestMethod(),
                body.length == 0 ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofByteArray(body))
                .build();
        try {
            HttpResponse<byte[]> response = http.send(request,
                    HttpResponse.BodyHandlers.ofByteArray());
            proxyCalls.set(index, call.complete(response.statusCode()));
            entry.put("status", response.statusCode());
            try {
                entry.put("answer", json.readTree(response.body()));
            } catch (IOException unparsable) {
                entry.put("answer", new String(response.body(),
                        StandardCharsets.UTF_8));
            }
            wire.add(entry);
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(response.statusCode(),
                    response.body().length);
            exchange.getResponseBody().write(response.body());
        } catch (IOException failure) {
            proxyCalls.set(index, call.complete(502));
            exchange.sendResponseHeaders(502, -1);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            exchange.sendResponseHeaders(502, -1);
        } finally {
            exchange.close();
        }
    }

    private void startHarness() throws Exception {
        Path home = Files.createDirectories(temporary.resolve("home"));
        Path config = Files.createDirectories(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort()
                + "/v1";
        json.writeValue(config.resolve("settings.json").toFile(), Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "telemetry", Map.of("enabled", false),
                "model", Map.of("name", "loss-fixture"),
                "modelProviders", Map.of("openai",
                        List.of(Map.of("id", "loss-fixture", "envKey",
                                "OPENAI_API_KEY", "baseUrl", modelUrl)))));
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--hostname", "127.0.0.1", "--port",
                Integer.toString(harnessPort), "--require-auth", "--no-web",
                "--workspace", temporary.resolve("decoy").toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:"
                        + brokerProxyPort,
                "--managed-runtime-broker-token", TOKEN)
                .directory(temporary.resolve("decoy").toFile())
                .redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.appendTo(
                        temporary.resolve("harness.log").toFile()));
        var env = builder.environment();
        env.clear();
        env.put("PATH", System.getenv("PATH"));
        env.putAll(Map.of("HOME", home.toString(), "QWEN_HOME",
                config.toString(), "QWEN_RUNTIME_DIR",
                home.resolve("runtime").toString(), "OPENAI_API_KEY",
                "fixture-only", "OPENAI_BASE_URL", modelUrl,
                "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", CAPABILITY,
                "QWEN_HOSTED_LIFECYCLE_V2_PROFILES", PROFILE,
                "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
        for (String key : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH",
                "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            env.put(key, home.resolve(key + ".json").toString());
        }
        harness = builder.start();
        waitFor(() -> {
            assertThat(harness.isAlive())
                    .as("Harness log: %s", temporary.resolve("harness.log"))
                    .isTrue();
            JsonNode capabilities = json.readTree(http.send(
                    HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                            + harnessPort + "/capabilities"))
                            .timeout(Duration.ofSeconds(2))
                            .header("Authorization", "Bearer " + TOKEN)
                            .build(),
                    HttpResponse.BodyHandlers.ofString()).body());
            bootId = capabilities.at("/hostedHarness/bootId").asText();
            assertThat(bootId).isNotBlank();
        });
    }

    private void waitFor(org.junit.jupiter.api.function.Executable assertion) {
        await().atMost(Duration.ofSeconds(120)).ignoreException(
                java.net.ConnectException.class).failFast(() -> {
                    if (modelFailure.get() != null) {
                        throw new AssertionError("Model fixture: "
                                + modelFailure.get(), modelFailure.get());
                    }
                }).untilAsserted(assertion::execute);
    }

    @AfterEach
    void stop() {
        try {
            StoreFaultGate.INSTANCE.clear();
            if (spring != null) {
                spring.close();
            }
        } finally {
            if (brokerProxy != null) {
                brokerProxy.stop(0);
            }
            if (model != null) {
                model.stop(0);
            }
            if (modelExecutor != null) {
                modelExecutor.close();
            }
            if (harness != null) {
                harness.destroyForcibly();
                try {
                    harness.waitFor(10, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            http.close();
            try {
                HostedDurableWorkers.stop(
                        temporary.resolve("broker"), json);
            } catch (Exception ignored) {
                // Best-effort teardown: a worker that refuses to stop must
                // not mask the case's own failure.
            }
            try {
                for (JsonNode event : fixtureEvents("mcp.start")) {
                    ProcessHandle.of(event.path("pid").asLong())
                            .filter(handle -> handle.info().commandLine()
                                    .map(command -> command
                                            .contains("mcp-fault.mjs"))
                                    .orElse(false))
                            .ifPresent(handle -> {
                                handle.destroyForcibly();
                                try {
                                    handle.onExit().get(10, TimeUnit.SECONDS);
                                } catch (Exception ignored) {
                                    // Best-effort teardown.
                                }
                            });
                }
            } catch (Exception ignored) {
                // Best-effort teardown for the stdio fixture.
            }
            saveEvidence();
        }
    }

    private void saveEvidence() {
        try {
            Path destination = Files.createDirectories(Path.of(
                    "target/fg12-cases/fg12f", tenant));
            System.out
                    .println("FG12F_EVIDENCE " + destination.toAbsolutePath());
            json.writeValue(destination.resolve("proxy.json").toFile(),
                    proxyCalls);
            json.writeValue(destination.resolve("wire.json").toFile(), wire);
            for (String name : List.of("harness.log", "processes.jsonl")) {
                Path source = temporary.resolve(name);
                if (Files.exists(source)) {
                    Files.copy(source, destination.resolve(source.getFileName()));
                }
            }
        } catch (Exception ignored) {
            // Evidence collection must not hide the case's own failure.
        }
    }

    @Configuration(proxyBeanMethods = false)
    static class StoreFaultConfiguration {
        @Bean
        @Primary
        JdbcManagedExtensionRecordStore faultingExtensionRecordStore(
                JdbcTemplate jdbc, AgentStateStore sessions,
                JdbcManagedTaskEventStore taskEvents) {
            return new FaultingExtensionRecordStore(jdbc, sessions, taskEvents,
                    StoreFaultGate.INSTANCE);
        }
    }

    private record ProxyCall(String method, String path, String kind,
            int status, boolean dropped, String operationId) {
        ProxyCall complete(int value) {
            return new ProxyCall(method, path, kind, value, dropped,
                    operationId);
        }
    }
}
