package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.HostedStreamGapSupport.Observer;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.springframework.jdbc.core.JdbcTemplate;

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
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.sessionLedger;
import static org.assertj.core.api.Assertions.assertThat;

// FG6e (#15750): the SSE-gap scenario driven through real public Workspace Turn
// admission, HarnessCoordinator event projection/batching, and public Turn
// status transitions without any test-only event relay. The name ends in
// GateSupport, like HostedChannelGateSupport, because
// scripts/check-failsafe-reports.js requires every ^Hosted.*Gate$ source to
// report a run and this body declares no test: HostedWorkspaceToolTurnIT drives it.
final class HostedPublicWorkspaceSseGapGateSupport {
    private static final String PROFILE = "hosted-workspace-files/1";
    private static final String TOKEN = "fg6e-public-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    private static final String TOOL_CALL_ID = "effect";
    private static final String FINAL_TEXT_PART_1 = "FG6e public workspace ";
    private static final String FINAL_TEXT_PART_2 = "turn finished once.";
    private static final String FINAL_TEXT = FINAL_TEXT_PART_1 + FINAL_TEXT_PART_2;
    private final ObjectMapper json = new ObjectMapper();
    private final String tenant = UUID.randomUUID().toString();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    private final AtomicReference<Throwable> proxyFailure = new AtomicReference<>();
    private final AtomicInteger modelCalls = new AtomicInteger();
    private final CountDownLatch secondModelCallEntered = new CountDownLatch(1);
    private final CountDownLatch releaseSecondModelReply = new CountDownLatch(1);
    private final List<String> brokerOperations = new CopyOnWriteArrayList<>();
    private final HostedStreamGapSupport driver = new HostedStreamGapSupport(
            "fg6e-public", "HOSTED_PUBLIC_SSE_GAP_EVIDENCE", tenant, json,
            modelRequests, modelFailure);
    private final HttpClient proxyHttp = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5)).build();
    private final Path temporary;
    private Path workspace;
    private Path decoy;
    private Path proof;
    private Path cli;
    private String node;
    private int port;
    private HttpServer brokerProxy;
    private ExecutorService proxyExecutor;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private Process harness;

    HostedPublicWorkspaceSseGapGateSupport(Path temporary) {
        this.temporary = temporary;
    }

    void run() throws Exception {
        assertThat(System.getProperty("mysql.url"))
                .as("FG6e public admission requires -Dmysql.url")
                .startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user"))
                .as("FG6e public admission requires -Dmysql.user")
                .isNotBlank();
        assertThat(System.getProperty("os.name").toLowerCase())
                .doesNotContain("windows");
        node = System.getProperty("node.executable");
        assertThat(node)
                .as("Pass -Dnode.executable with an absolute Node.js 22+ path")
                .isNotBlank();
        cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js"))
                .toAbsolutePath().normalize();
        assertThat(cli).isRegularFile();

        Path tempRoot = temporary.toRealPath();
        workspace = Files.createDirectories(tempRoot.resolve("workspace/child"));
        Files.setLastModifiedTime(workspace.getParent(), FileTime.fromMillis(1));
        proof = workspace.resolve("proof.txt");
        Files.writeString(proof, "x");
        decoy = Files.createDirectory(tempRoot.resolve("decoy"));
        Files.writeString(decoy.resolve("proof.txt"), "decoy");
        Files.createDirectory(tempRoot.resolve("broker"),
                PosixFilePermissions.asFileAttribute(
                        PosixFilePermissions.fromString("rwx------")));

        Path repoRoot = cli.getParent().getParent();
        Path readGate = repoRoot.resolve("integration-tests/helpers/hosted-file-read-gate.mjs");
        assertThat(readGate).isRegularFile();
        Path worker = tempRoot.resolve("worker.mjs");
        Files.writeString(worker, "await import("
                + json.writeValueAsString(readGate.toUri().toString()) + ");\n"
                + "process.argv[1] = " + json.writeValueAsString(cli.toString()) + ";\n"
                + "await import(" + json.writeValueAsString(cli.toUri().toString()) + ");\n");

        port = reservePort();
        brokerProxy = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        proxyExecutor = Executors.newVirtualThreadPerTaskExecutor();
        brokerProxy.setExecutor(proxyExecutor);
        brokerProxy.createContext("/", this::forwardBroker);
        brokerProxy.start();

        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();

        try {
            driver.startSpring(port, PROFILE, TOKEN, CAPABILITY, tempRoot, workspace, node);
            startHarness(tempRoot);
            executeScenario();
        } finally {
            releaseSecondModelReply.countDown();
            Files.deleteIfExists(proof.resolveSibling("proof.txt.read-gate"));
            driver.stop(Path.of("target/fg6e-public-cases", tenant),
                    List.of("harness-1.log"), model, modelExecutor, harness);
            if (brokerProxy != null) {
                brokerProxy.stop(0);
            }
            if (proxyExecutor != null) {
                proxyExecutor.shutdownNow();
                proxyExecutor.close();
            }
            proxyHttp.close();
        }
    }

    private void executeScenario() throws Exception {
        String agent = driver.api("POST", "/v1/agents", Map.of(
                "model", Map.of(),
                "instructions", "Perform the workspace file edit once.",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", PROFILE)),
                "permission_policy", Map.of("approval_mode", "yolo")),
                "fg6e-definition", 202).path("id").asText();
        String session = driver.createSession(agent, "fg6e-session");

        Observer publicCut = driver.openObserver("public", session, 0);
        Observer webCut = driver.openObserver("webshell", session, 0);
        publicCut.awaitFrameType("session.created");
        webCut.awaitFrameType("session.created");

        String turn = driver.submit(session, "FG6E_PUBLIC_EDIT");

        Path readEntered = proof.resolveSibling("proof.txt.read-entered");
        driver.waitFor(() -> {
            assertThat(proxyFailure.get()).isNull();
            assertThat(readEntered).exists();
        });
        assertThat(Files.isRegularFile(proof)).isTrue();
        assertThat(Files.readString(proof)).isEqualTo("x");

        // Confirm public Turn admission transitioned to running and both
        // observers received the coordinator-persisted in-progress tool update.
        driver.waitFor(() -> {
            assertThat(driver.turnStatus(session, turn)).isEqualTo("RUNNING");
            assertThat(publicTurnStatus(session, turn)).isEqualTo("running");
        });
        publicCut.awaitFrameMatching(frame -> isToolUpdate(frame, "in_progress"));
        webCut.awaitFrameMatching(frame -> isToolUpdate(frame, "in_progress"));

        String executionCallId = assertExecution(session, null, false);

        // Disconnect both observers while the Edit is still held inside the worker.
        publicCut.abort();
        webCut.abort();
        long publicCutAt = publicCut.lastSequence();
        long webCutAt = webCut.lastSequence();
        assertThat(publicCutAt).isGreaterThanOrEqualTo(2L);
        assertThat(webCutAt).isGreaterThanOrEqualTo(2L);

        // Release the Edit read gate while both observers are disconnected.
        // The fake model holds the second inference response so the completed
        // tool update commits durably while the Turn is still running.
        Files.delete(proof.resolveSibling("proof.txt.read-gate"));
        assertThat(secondModelCallEntered.await(45, TimeUnit.SECONDS))
                .as("second model call after Edit settlement").isTrue();
        assertThat(proxyFailure.get()).isNull();
        assertThat(Files.readString(proof)).isEqualTo("xx");
        assertExecution(session, executionCallId, true);

        long[] completedToolSeq = {0L};
        driver.waitFor(() -> {
            List<Map<String, Object>> ledger = sessionLedger(driver.jdbc(), tenant, session);
            long seq = findToolUpdateSequence(ledger, "completed");
            assertThat(seq).as("committed completed tool update in ledger")
                    .isGreaterThan(Math.max(publicCutAt, webCutAt));
            completedToolSeq[0] = seq;
        });
        assertThat(driver.turnStatus(session, turn)).isEqualTo("RUNNING");
        assertThat(publicTurnStatus(session, turn)).isEqualTo("running");
        assertThat(sessionLedger(driver.jdbc(), tenant, session))
                .noneMatch(row -> "turn.completed".equals(row.get("event_type")));

        // Reconnect both observers: public sends conflicting after=0 alongside
        // Last-Event-ID so header precedence is pinned; WebShell sends afterSequence.
        Observer publicResumed = driver.openObserver("public", session, publicCutAt, true);
        Observer webResumed = driver.openObserver("webshell", session, webCutAt);
        publicResumed.awaitSequenceAtLeast(completedToolSeq[0]);
        webResumed.awaitSequenceAtLeast(completedToolSeq[0]);

        assertThat(publicResumed.frames().getFirst().path("sequence").asLong())
                .as("public Last-Event-ID overrides after=0 with strict >")
                .isEqualTo(publicCutAt + 1);
        assertThat(webResumed.frames().getFirst().path("sequence").asLong())
                .as("WebShell afterSequence resumes with strict >")
                .isEqualTo(webCutAt + 1);
        assertThat(driver.turnStatus(session, turn)).isEqualTo("RUNNING");

        // Release the final model reply so both already-reconnected observers
        // receive the live-tail text deltas and turn.completed on those streams.
        releaseSecondModelReply.countDown();
        driver.awaitCompleted(session, turn);
        assertThat(publicTurnStatus(session, turn)).isEqualTo("completed");

        List<JsonNode> publicView = publicResumed.continueFrom(publicCut, session);
        List<JsonNode> webView = webResumed.continueFrom(webCut, session);

        String toolItemId = assertLedgerAndProjections(session, turn, publicView, webView,
                publicCutAt, webCutAt, completedToolSeq[0]);
        assertPublicJsonAndTranscript(session, toolItemId, publicView, webView);

        // Close the Session through the public API to confirm clean runtime release.
        String closeOperation = driver.api("POST", "/v1/agents/sessions/" + session + "/close",
                Map.of(), "fg6e-close", 202).path("id").asText();
        driver.waitFor(() -> assertThat(driver.api("GET",
                "/v1/agents/sessions/" + session + "/operations/" + closeOperation,
                null, null, 200).path("status").asText()).isEqualTo("completed"));

        assertThat(Files.readString(proof)).isEqualTo("xx");
        assertThat(Files.readString(decoy.resolve("proof.txt"))).isEqualTo("decoy");
        assertThat(modelCalls.get()).isEqualTo(2);
        assertThat(modelRequests).hasSize(2);
        assertThat(modelFailure.get()).isNull();
        assertThat(proxyFailure.get()).isNull();
        for (String op : List.of("acquire", "prepare", "start", "release")) {
            assertThat(brokerOperations.stream().filter(op::equals).count())
                    .as("broker %s count in %s", op, brokerOperations)
                    .isEqualTo(1L);
        }
        assertThat(brokerOperations).doesNotContain("cancel");
        assertThat(driver.jdbc().queryForObject(
                "SELECT session_state FROM ma_runtime_session WHERE tenant_id = ? AND harness_session_id = ?",
                String.class, tenant, session)).isEqualTo("RELEASED");
        assertThat(driver.jdbc().queryForObject(
                "SELECT execution_storage_id FROM ma_runtime_session WHERE tenant_id = ? AND harness_session_id = ?",
                String.class, tenant, session)).isNull();
        System.out.println("FG6E_PUBLIC_WORKSPACE_OK session=" + session
                + " turn=" + turn + " events=" + publicView.size());
    }

    private String assertLedgerAndProjections(String session, String turn,
            List<JsonNode> publicView, List<JsonNode> webView,
            long publicCutAt, long webCutAt, long completedToolSeq) {
        List<Map<String, Object>> ledger = driver.jdbc().queryForList(
                "SELECT sequence_id, CAST(turn_id AS CHAR) AS turn_id, event_type, source_key"
                        + " FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = ''"
                        + " ORDER BY sequence_id", tenant, session);
        assertThat(publicView).hasSize(ledger.size());
        assertThat(webView).hasSize(ledger.size());
        List<String> types = ledger.stream().map(row -> row.get("event_type").toString()).toList();
        assertThat(types).containsSubsequence("session.created", "turn.accepted", "turn.started",
                "item.tool_call.updated", "item.tool_call.updated",
                "item.output_text.delta", "turn.completed");
        Set<String> sourceKeys = new HashSet<>();
        for (Map<String, Object> row : ledger) {
            long seq = ((Number) row.get("sequence_id")).longValue();
            String type = row.get("event_type").toString();
            if (seq > 1L) {
                assertThat(row.get("turn_id")).isEqualTo(turn);
            }
            if ("item.tool_call.updated".equals(type) || "item.output_text.delta".equals(type)
                    || "turn.completed".equals(type)) {
                String sourceKey = row.get("source_key") == null ? "" : row.get("source_key").toString();
                assertThat(sourceKey).as("coordinator source_key for %s at seq %d", type, seq).isNotBlank();
                assertThat(sourceKeys.add(sourceKey))
                        .as("unique coordinator source_key at seq %d", seq).isTrue();
            }
        }
        String publicItemId = assertSurfaceToolAndTerminal("public", publicView, publicCutAt, completedToolSeq);
        String webItemId = assertSurfaceToolAndTerminal("webshell", webView, webCutAt, completedToolSeq);
        assertThat(webItemId).isEqualTo(publicItemId);
        return publicItemId;
    }

    private String assertSurfaceToolAndTerminal(String surface, List<JsonNode> view,
            long cutAt, long completedToolSeq) {
        List<JsonNode> toolUpdates = view.stream()
                .filter(frame -> "item.tool_call.updated".equals(frame.path("type").asText())
                        && TOOL_CALL_ID.equals(frame.path("data").path("toolCallId").asText()))
                .toList();
        assertThat(toolUpdates).as("%s tool updates", surface).hasSize(2);
        assertThat(toolUpdates.get(0).path("data").path("name").asText()).isEqualTo("edit");
        assertThat(toolUpdates.get(0).path("data").path("status").asText()).isEqualTo("in_progress");
        assertThat(toolUpdates.get(0).path("sequence").asLong()).isLessThanOrEqualTo(cutAt);
        assertThat(toolUpdates.get(1).path("data").path("name").asText()).isEqualTo("edit");
        assertThat(toolUpdates.get(1).path("data").path("status").asText()).isEqualTo("completed");
        assertThat(toolUpdates.get(1).path("sequence").asLong()).isGreaterThan(cutAt);
        assertThat(toolUpdates.get(1).path("sequence").asLong()).isEqualTo(completedToolSeq);
        String itemId = toolUpdates.get(0).path("data").path("itemId").asText();
        assertThat(itemId).isNotBlank();
        assertThat(toolUpdates.get(1).path("data").path("itemId").asText()).isEqualTo(itemId);

        List<JsonNode> deltas = view.stream()
                .filter(frame -> "item.output_text.delta".equals(frame.path("type").asText()))
                .toList();
        assertThat(deltas).as("%s assistant deltas", surface).isNotEmpty();
        assertThat(deltas.getFirst().path("sequence").asLong()).isGreaterThan(completedToolSeq);
        StringBuilder text = new StringBuilder();
        for (JsonNode delta : deltas) {
            text.append(delta.path("data").path("text").asText());
        }
        assertThat(text.toString()).isEqualTo(FINAL_TEXT);

        List<JsonNode> terminals = view.stream()
                .filter(frame -> "turn.completed".equals(frame.path("type").asText()))
                .toList();
        assertThat(terminals).as("%s single terminal", surface).hasSize(1);
        assertThat(terminals.getFirst().path("sequence").asLong())
                .isEqualTo(view.getLast().path("sequence").asLong())
                .isGreaterThan(completedToolSeq);
        return itemId;
    }

    private void assertPublicJsonAndTranscript(String session, String toolItemId,
            List<JsonNode> publicView, List<JsonNode> webView) throws Exception {
        JsonNode jsonEvents = driver.api("GET",
                "/v1/agents/sessions/" + session + "/events?after=0&limit=100",
                null, null, 200);
        List<JsonNode> listed = new ArrayList<>();
        jsonEvents.path("data").forEach(listed::add);
        assertThat(listed).isEqualTo(publicView);

        long lastSequence = publicView.getLast().path("sequence").asLong();
        JsonNode[] transcriptHolder = new JsonNode[1];
        driver.waitFor(() -> {
            JsonNode transcript = driver.api("POST", "/api/agent/web-shell/v1/transcript/query",
                    Map.of("sessionId", session, "limit", 100), null, 200);
            assertThat(transcript.path("coveredSequence").asLong()).isEqualTo(lastSequence);
            transcriptHolder[0] = transcript;
        });
        JsonNode transcript = transcriptHolder[0];
        assertThat(transcript.path("lastSequence").asLong()).isEqualTo(lastSequence);
        assertThat(transcript.path("hasMore").asBoolean()).isFalse();

        List<JsonNode> toolItems = new ArrayList<>();
        StringBuilder assistantText = new StringBuilder();
        for (JsonNode item : transcript.path("items")) {
            if ("tool_call".equals(item.path("type").asText())) {
                toolItems.add(item);
            } else if ("assistant".equals(item.path("role").asText())) {
                for (JsonNode part : item.path("content")) {
                    assistantText.append(part.path("text").asText(""));
                }
            }
        }
        assertThat(toolItems).hasSize(1);
        assertThat(toolItems.getFirst().path("itemId").asText()).isEqualTo(toolItemId);
        assertThat(toolItems.getFirst().path("status").asText()).isEqualTo("completed");
        assertThat(toolItems.getFirst().path("attributes").path("toolCallId").asText())
                .isEqualTo(TOOL_CALL_ID);
        assertThat(assistantText.toString()).isEqualTo(FINAL_TEXT);

        List<JsonNode> controlEvents = new ArrayList<>();
        transcript.path("events").forEach(controlEvents::add);
        assertThat(controlEvents)
                .noneMatch(event -> "item.tool_call.updated".equals(event.path("type").asText())
                        || "item.output_text.delta".equals(event.path("type").asText()));
        assertThat(controlEvents.stream()
                .filter(event -> "turn.completed".equals(event.path("type").asText()))
                .toList()).isEqualTo(webView.stream()
                .filter(frame -> "turn.completed".equals(frame.path("type").asText()))
                .toList());
    }

    private String assertExecution(String session, String expectedCallId, boolean finished) {
        JdbcTemplate jdbc = driver.jdbc();
        var rows = jdbc.queryForList("SELECT " + ManagedSchemaProjection.TOOL_EXECUTION.columns()
                + " FROM ma_tool_execution WHERE harness_session_id = ?", session);
        assertThat(rows).hasSize(1);
        var execution = rows.getFirst();
        String callId = execution.get("execution_call_id").toString();
        if (expectedCallId != null) {
            assertThat(callId).isEqualTo(expectedCallId);
        }
        assertThat(execution.get("execution_state")).isEqualTo(finished ? "SETTLED" : "EXECUTING");
        assertThat(execution.get("execution_status")).isEqualTo(finished ? "success" : null);
        assertThat(((Number) execution.get("dispatch_generation")).intValue()).isEqualTo(1);
        return callId;
    }

    private String publicTurnStatus(String session, String turn) throws Exception {
        return driver.api("GET", "/v1/agents/sessions/" + session + "/turns/" + turn,
                null, null, 200).path("status").asText();
    }

    private boolean isToolUpdate(JsonNode frame, String status) {
        return "item.tool_call.updated".equals(frame.path("type").asText())
                && TOOL_CALL_ID.equals(frame.path("data").path("toolCallId").asText())
                && status.equals(frame.path("data").path("status").asText());
    }

    private long findToolUpdateSequence(List<Map<String, Object>> ledger, String status)
            throws IOException {
        for (Map<String, Object> row : ledger) {
            if (!"item.tool_call.updated".equals(row.get("event_type"))) {
                continue;
            }
            JsonNode payload = json.readTree(row.get("data_json").toString());
            if (TOOL_CALL_ID.equals(payload.path("toolCallId").asText())
                    && status.equals(payload.path("status").asText())) {
                return ((Number) row.get("sequence_id")).longValue();
            }
        }
        return 0L;
    }

    private void forwardBroker(HttpExchange exchange) throws IOException {
        try {
            byte[] body = exchange.getRequestBody().readAllBytes();
            URI incoming = exchange.getRequestURI();
            String path = incoming.getPath();
            String operation = "GET".equals(exchange.getRequestMethod()) ? "status"
                    : path.substring(path.lastIndexOf(':') + 1);
            brokerOperations.add(operation);
            if ("start".equals(operation)) {
                Files.writeString(proof.resolveSibling("proof.txt.read-gate"), "");
            }
            String query = incoming.getRawQuery();
            URI upstream = URI.create("http://127.0.0.1:" + port + incoming.getRawPath()
                    + (query == null ? "" : "?" + query));
            HttpRequest.Builder forward = HttpRequest.newBuilder(upstream)
                    .timeout(Duration.ofSeconds(60))
                    .method(exchange.getRequestMethod(), body.length == 0
                            ? HttpRequest.BodyPublishers.noBody()
                            : HttpRequest.BodyPublishers.ofByteArray(body));
            String auth = exchange.getRequestHeaders().getFirst("Authorization");
            if (auth != null) {
                forward.header("Authorization", auth);
            }
            String contentType = exchange.getRequestHeaders().getFirst("Content-Type");
            if (contentType != null) {
                forward.header("Content-Type", contentType);
            }
            HttpResponse<byte[]> reply = proxyHttp.send(forward.build(),
                    HttpResponse.BodyHandlers.ofByteArray());
            reply.headers().firstValue("content-type")
                    .ifPresent(value -> exchange.getResponseHeaders().set("Content-Type", value));
            byte[] responseBody = reply.body() == null ? new byte[0] : reply.body();
            exchange.sendResponseHeaders(reply.statusCode(),
                    responseBody.length == 0 ? -1 : responseBody.length);
            if (responseBody.length > 0) {
                exchange.getResponseBody().write(responseBody);
            }
        } catch (Throwable error) {
            proxyFailure.compareAndSet(null, error);
            byte[] bytes = error.toString().getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(500, bytes.length);
            exchange.getResponseBody().write(bytes);
        } finally {
            exchange.close();
        }
    }

    private void modelReply(HttpExchange exchange) throws IOException {
        try {
            JsonNode request = json.readTree(exchange.getRequestBody());
            modelRequests.add(request);
            int callNumber = modelCalls.incrementAndGet();
            assertThat(callNumber).as("SSE reconnect must not restart inference")
                    .isLessThanOrEqualTo(2);
            List<JsonNode> toolResults = new ArrayList<>();
            for (JsonNode message : request.path("messages")) {
                if ("tool".equals(message.path("role").asText())) {
                    toolResults.add(message);
                }
            }
            List<String> toolNames = new ArrayList<>();
            request.path("tools").forEach(tool -> toolNames.add(
                    tool.at("/function/name").asText()));
            assertThat(toolNames).contains("edit");

            StringBuilder sse = new StringBuilder();
            if (toolResults.isEmpty()) {
                var chunk = baseChunk();
                var choice = chunk.putArray("choices").addObject().put("index", 0);
                choice.putObject("delta").put("role", "assistant")
                        .putArray("tool_calls").addObject().put("index", 0)
                        .put("id", TOOL_CALL_ID).put("type", "function")
                        .putObject("function").put("name", "edit")
                        .put("arguments", json.writeValueAsString(Map.of(
                                "file_path", "proof.txt",
                                "old_string", "x",
                                "new_string", "xx",
                                "replace_all", true)));
                choice.putNull("finish_reason");
                sse.append("data: ").append(json.writeValueAsString(chunk)).append("\n\n");
                choice.putObject("delta");
                choice.put("finish_reason", "tool_calls");
                sse.append("data: ").append(json.writeValueAsString(chunk))
                        .append("\n\ndata: [DONE]\n\n");
            } else {
                secondModelCallEntered.countDown();
                assertThat(releaseSecondModelReply.await(45, TimeUnit.SECONDS))
                        .as("release second model reply").isTrue();
                var first = baseChunk();
                var firstChoice = first.putArray("choices").addObject().put("index", 0);
                firstChoice.putObject("delta").put("role", "assistant")
                        .put("content", FINAL_TEXT_PART_1);
                firstChoice.putNull("finish_reason");
                sse.append("data: ").append(json.writeValueAsString(first)).append("\n\n");

                var second = baseChunk();
                var secondChoice = second.putArray("choices").addObject().put("index", 0);
                secondChoice.putObject("delta").put("content", FINAL_TEXT_PART_2);
                secondChoice.putNull("finish_reason");
                sse.append("data: ").append(json.writeValueAsString(second)).append("\n\n");

                secondChoice.putObject("delta");
                secondChoice.put("finish_reason", "stop");
                sse.append("data: ").append(json.writeValueAsString(second))
                        .append("\n\ndata: [DONE]\n\n");
            }
            byte[] response = sse.toString().getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } catch (Throwable failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
    }

    private com.fasterxml.jackson.databind.node.ObjectNode baseChunk() {
        return json.createObjectNode().put("id", "fg6e-public-turn")
                .put("object", "chat.completion.chunk").put("created", 0)
                .put("model", "fg6e-public-fixture");
    }

    private void startHarness(Path tempRoot) throws Exception {
        Path home = Files.createDirectory(tempRoot.resolve("home-1"));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        json.writeValue(config.resolve("settings.json").toFile(), Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "telemetry", Map.of("enabled", false),
                "model", Map.of("name", "fg6e-public-fixture"),
                "modelProviders", Map.of("openai", List.of(Map.of(
                        "id", "fg6e-public-fixture",
                        "envKey", "OPENAI_API_KEY",
                        "baseUrl", modelUrl)))));
        Path healthFile = home.resolve("runtime").resolve("hosted-harness-health.json");
        Path harnessLog = tempRoot.resolve("harness-1.log");
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--require-auth", "--no-web",
                "--workspace", decoy.toString(),
                "--managed-runtime-broker-url",
                "http://127.0.0.1:" + brokerProxy.getAddress().getPort(),
                "--managed-runtime-broker-token", TOKEN)
                .directory(decoy.toFile())
                .redirectErrorStream(true)
                .redirectOutput(harnessLog.toFile());
        var env = builder.environment();
        env.clear();
        env.put("PATH", System.getenv("PATH"));
        env.putAll(Map.of(
                "HOME", home.toString(),
                "QWEN_HOME", config.toString(),
                "QWEN_RUNTIME_DIR", home.resolve("runtime").toString(),
                "QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString(),
                "OPENAI_API_KEY", "fixture-only",
                "OPENAI_BASE_URL", modelUrl,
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
}
