package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.awaitility.core.ThrowingRunnable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.util.FileSystemUtils;

import java.io.ByteArrayOutputStream;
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
import java.util.stream.IntStream;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.quote;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertAll;

/**
 * A shared External worker restarts in place, on its original boot document and endpoint, under a Session whose
 * extension package brings MCP and a command Hook. The next Turn must run both on the restarted worker, and the
 * Session must still close. A command on the worker also outlives a restart of the server. Once the provider confirms
 * that a container is gone for good, its Sessions go on in a new one. Background Shells and Monitors outlive the
 * server and the Harness, and end with the worker that ran them.
 */
@DisabledOnOs(OS.WINDOWS)
class HostedExternalWorkerRestartIT {
    private static final String PROFILE = "hosted-workspace-shell/1";
    private static final String TOKEN = "external-restart-fixture-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    private static final String WORKSPACE = "workspace";
    private static final FileAttribute<Set<PosixFilePermission>> OWNER_ONLY =
            PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------"));

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();
    private final String tenant = UUID.randomUUID().toString();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    private final Map<String, byte[]> objects = new ConcurrentHashMap<>();
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private Path cli;
    private Path mount;
    private Path evidence;
    private String node;
    private int port;
    private int workerPort;
    private int publicationPort;
    private int boots;
    private int workerBoots;
    private int sessions;
    private String writerLease = "15s";
    private boolean serverObserves;
    private boolean workerObserves;
    private Pin extension;
    private HttpServer model;
    private HttpServer provider;
    private ExecutorService executor;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private Process harness;
    private volatile Process worker;
    private volatile Path container;
    private final List<String> containers = new CopyOnWriteArrayList<>();
    private final Map<String, Map<String, String>> terminated = new ConcurrentHashMap<>();

    @ParameterizedTest(name = "replaceHarness={0}")
    @ValueSource(booleans = {false, true})
    @Timeout(180)
    void mcpAndHookSessionContinuesAndClosesOnARestartedExternalWorker(boolean replaceHarness) throws Exception {
        boot();
        String session = openSession();
        completeTurn(session, "EXT_BEFORE");
        assertEffects("EXT_BEFORE");
        assertThat(api("GET", "/v1/agents/sessions/" + session + "/extensions", null, null, 200)
                .path("degradedComponents").path(extension.extensionId()).toString()).isEqualTo("[\"workflows\"]");

        if (replaceHarness) {
            stop(harness);
        }
        restartWorker();
        if (replaceHarness) {
            startHarness();
        }
        completeTurn(session, "EXT_AFTER");
        assertEffects("EXT_BEFORE", "EXT_AFTER");
        assertThat(events("hook.call")).hasSize(2);

        restartWorker();
        close(session);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(180)
    void callsApprovedAfterARestartRunOnceOrAreCalledAgain() throws Exception {
        boot();
        String session = openSession();
        String write = submit(session, "EXT_WRITE");
        awaitApproval(session);
        restartWorker();
        awaitCompleted(session, write, "EXT_WRITE");
        assertThat(mount.resolve("approved.txt")).hasContent("EXT_WRITE");

        String shell = submit(session, "EXT_SHELL");
        awaitApproval(session);
        restartWorker();
        awaitCompleted(session, shell, "EXT_SHELL");
        assertThat(mount.resolve("shell.txt")).hasContent("EXT_SHELL");

        String call = submit(session, "EXT_AGAIN");
        awaitApproval(session);
        restartWorker();
        awaitCompleted(session, call, "EXT_AGAIN");
        assertEffects("EXT_AGAIN");
        assertThat(jdbc.queryForList("SELECT execution_status FROM ma_tool_execution WHERE harness_session_id = ?"
                + " ORDER BY id", String.class, session)).containsExactly("success", "success", "not_started", "success");
        close(session);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(180)
    void aCommandOnAKilledWorkerIsGivenUpOnceTheNextWorkerProvesItStopped() throws Exception {
        boot();
        String session = openSession();
        String turn = submit(session, "EXT_LONG");
        Path pid = mount.resolve("long.pid");
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            allow(session);
            assertThat(pid).isNotEmptyFile();
        });
        ProcessHandle command = ProcessHandle.of(Long.parseLong(Files.readString(pid).trim())).orElseThrow();

        Path ledger = ledger();
        await().atMost(Duration.ofSeconds(10)).until(() -> Files.readString(ledger).contains("\"pgid\":" + command.pid()));

        // Without a readable record of the killed worker, nothing is stopped and nothing is given up.
        killWorker();
        byte[] record = Files.readAllBytes(ledger);
        Files.writeString(ledger, "{}");
        startWorker();
        api("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.cancel", "turn_id", turn), "cancel", 202);
        await().during(Duration.ofSeconds(5)).atMost(Duration.ofSeconds(30))
                .until(() -> executionState(session), "UNKNOWN"::equals);
        assertThat(command.isAlive()).isTrue();

        killWorker();
        Files.write(ledger, record);
        startWorker();
        // The shared worker takes the write of another Session only after the lost call is given up.
        String other = openSession();
        completeTurn(other, "EXT_WRITE");
        assertThat(mount.resolve("approved.txt")).hasContent("EXT_WRITE");
        assertThat(executionState(session)).isEqualTo("ABANDONED");
        assertThat(command.isAlive()).isFalse();
        await().atMost(Duration.ofSeconds(60)).until(() -> turnStatus(session, turn), "CANCELLED"::equals);
        completeTurn(session, "EXT_SHELL");
        assertThat(mount.resolve("shell.txt")).hasContent("EXT_SHELL");

        // The close leaves the given-up call as it is, and the command of the other Session running.
        String running = startCommand(other, "EXT_OUTLIVE", "outlive.txt");
        close(session);
        assertThat(jdbc.queryForList("SELECT execution_state FROM ma_tool_execution WHERE harness_session_id = ? ORDER BY id",
                String.class, session)).containsExactly("ABANDONED", "SETTLED");
        Files.createFile(mount.resolve("go"));
        awaitCompleted(other, running, "EXT_OUTLIVE");
        close(other);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(180)
    void aCommandOutlivesTheServerThatStartedItAndCanStillBeCancelled() throws Exception {
        writerLease = "60s";
        boot();
        String session = openSession();
        String turn = startCommand(session, "EXT_OUTLIVE", "outlive.txt");
        restartServer();
        Files.createFile(mount.resolve("go"));
        // The model answers only if it got the output from before and after the restart.
        awaitCompleted(session, turn, "EXT_OUTLIVE");
        assertThat(mount.resolve("outlive.txt")).hasContent("run");

        String endless = startCommand(session, "EXT_LONG", "long.pid");
        ProcessHandle command = ProcessHandle.of(Long.parseLong(Files.readString(mount.resolve("long.pid")).trim())).orElseThrow();
        restartServer();
        api("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.cancel", "turn_id", endless), "cancel", 202);
        await().atMost(Duration.ofSeconds(60)).until(() -> turnStatus(session, endless), "CANCELLED"::equals);
        assertThat(command.isAlive()).isFalse();

        completeTurn(session, "EXT_SHELL");
        assertThat(jdbc.queryForList("SELECT execution_status FROM ma_tool_execution WHERE harness_session_id = ?"
                + " ORDER BY id", String.class, session)).containsExactly("success", "cancelled", "success");
        close(session);
        assertThat(modelFailure.get()).isNull();
    }

    @ParameterizedTest(name = "server={0}, worker={1}")
    @CsvSource({"false,false", "true,false", "false,true"})
    @Timeout(180)
    void aBackgroundCommandIsRefusedToTheModelAndTheSessionGoesOn(boolean server, boolean worker) throws Exception {
        serverObserves = server;
        workerObserves = worker;
        boot();
        String session = openSession();
        completeTurn(session, "EXT_BACKGROUND");
        assertThat(mount.resolve("background.txt")).doesNotExist();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                Long.class, session)).as("nothing reaches the Broker").isZero();
        completeTurn(session, "EXT_SHELL");
        assertThat(mount.resolve("shell.txt")).hasContent("EXT_SHELL");
        close(session);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(420)
    void backgroundWorkOutlivesTheServerAndTheHarness() throws Exception {
        bootWithBackgroundWork();
        String session = openSession();
        ProcessHandle shell = startBackground(session, "EXT_RUN_A");
        ProcessHandle watch = startBackground(session, "EXT_WATCH_A");
        assertWork(2);
        awaitMoreOutput(session);
        completeTurn(session, "EXT_SHELL");

        restartServer();
        awaitMoreOutput(session);
        // The next Harness reads on, although the Turn it finds still waits for an answer.
        String turn = submit(session, "EXT_AGAIN");
        awaitApproval(session);
        stop(harness);
        startHarness();
        awaitMoreOutput(session);
        awaitCompleted(session, turn, "EXT_AGAIN");
        assertThat(List.of(shell.isAlive(), watch.isAlive())).containsOnly(true);

        // What the Monitor sees starts one Turn in the idle Session.
        Files.createFile(mount.resolve("EXT_WATCH_A.say"));
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            allow(session);
            assertEffects("EXT_AGAIN", "EXT_PING");
        });
        Files.createFile(mount.resolve("EXT_RUN_A.end"));
        awaitTask(session, "child_run", "completed");
        assertThat(run(session, "child_run").path("exitCode").asInt()).isZero();
        assertEveryLineOnce(session, "end");
        assertThat(taskState(session, "monitor_run")).isEqualTo("running");

        close(session);
        assertThat(watch.isAlive()).isFalse();
        assertThat(taskState(session, "monitor_run")).isEqualTo("cancelled");
        assertThat(events("mcp.effect")).hasSize(2);
        assertWork(0);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(420)
    void aStoppedBackgroundRunKeepsItsLastOutputAndTheRunsOfOthersGoOn() throws Exception {
        bootWithBackgroundWork();
        String session = openSession();
        String other = openSession();
        ProcessHandle shell = startBackground(session, "EXT_RUN_A");
        ProcessHandle watch = startBackground(session, "EXT_WATCH_A");
        ProcessHandle kept = startBackground(other, "EXT_RUN_B");
        awaitMoreOutput(session);

        cancelTask(session, "child_run");
        awaitTask(session, "child_run", "cancelled");
        cancelTask(session, "monitor_run");
        awaitTask(session, "monitor_run", "cancelled");
        assertThat(List.of(shell.isAlive(), watch.isAlive())).containsOnly(false);
        assertEveryLineOnce(session, "bye");

        ProcessHandle closed = startBackground(session, "EXT_RUN_C");
        awaitMoreOutput(session);
        close(session);
        assertThat(closed.isAlive()).isFalse();
        assertThat(taskState(session, "child_run")).isEqualTo("cancelled");
        assertEveryLineOnce(session, "bye");

        assertThat(kept.isAlive()).isTrue();
        awaitMoreOutput(other);
        cancelTask(other, "child_run");
        restartServer();
        awaitTask(other, "child_run", "cancelled");
        assertThat(kept.isAlive()).isFalse();
        assertEveryLineOnce(other, "bye");
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT state FROM ma_operation WHERE operation_kind = 'TASK_CANCEL' AND session_id = ?",
                String.class, other)).isEqualTo("COMPLETED"));
        close(other);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(420)
    void aRestartedWorkerEndsTheBackgroundRunsOnlyWithProof() throws Exception {
        bootWithBackgroundWork();
        String session = openSession();
        String other = openSession();
        ProcessHandle watch = startBackground(session, "EXT_WATCH_A");
        List<ProcessHandle> processes = List.of(watch, startBackground(session, "EXT_RUN_A"),
                startBackground(other, "EXT_RUN_B"));
        awaitMoreOutput(session);
        awaitMoreOutput(other);

        killWorker();
        Path ledger = ledger();
        byte[] record = Files.readAllBytes(ledger);
        Files.writeString(ledger, "{}");
        startWorker();
        await().during(Duration.ofSeconds(10)).atMost(Duration.ofSeconds(30)).until(() -> List.of(
                taskState(session, "child_run"), taskState(session, "monitor_run"), taskState(other, "child_run")),
                states -> states.stream().allMatch("running"::equals));
        // The others write, so they end with the pipe of their Worker.
        assertThat(watch.isAlive()).isTrue();

        killWorker();
        Files.write(ledger, record);
        startWorker();
        awaitTask(session, "child_run", "failed");
        awaitTask(session, "monitor_run", "failed");
        awaitTask(other, "child_run", "failed");
        assertThat(processes).noneMatch(ProcessHandle::isAlive);
        assertEveryLineOnce(session, null);
        assertEveryLineOnce(other, null);
        assertThat(Files.readAllLines(mount.resolve("EXT_RUN_A.pid"))).as("nothing runs again").hasSize(1);

        completeTurn(session, "EXT_SHELL");
        ProcessHandle next = startBackground(session, "EXT_RUN_C");
        awaitMoreOutput(session);
        restartWorker();
        // A Worker that is told to exit stops the run itself, and its last entry may still be pulled.
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() ->
                assertThat(taskState(session, "child_run")).isIn("cancelled", "failed"));
        assertThat(next.isAlive()).isFalse();
        close(session);
        close(other);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(420)
    void aDeletedContainerEndsItsBackgroundRuns() throws Exception {
        bootWithBackgroundWork();
        String session = openSession();
        startBackground(session, "EXT_RUN_A");
        startBackground(session, "EXT_WATCH_A");
        awaitMoreOutput(session);

        deleteContainer();
        awaitTask(session, "child_run", "failed");
        awaitTask(session, "monitor_run", "failed");
        assertEveryLineOnce(session, null);
        assertWork(0);
        completeTurn(session, "EXT_SHELL");
        assertThat(containers).hasSize(2);
        close(session);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(240)
    void sessionsGoOnInANewContainerAndCloseWithoutOne() throws Exception {
        boot();
        String idle = openSession();
        completeTurn(idle, "EXT_WRITE");
        String session = openSession();
        completeTurn(session, "EXT_BEFORE");
        // This replaces a file, and only the container keeps the backup.
        completeTurn(session, "EXT_WRITE");

        deleteContainer();
        completeTurn(session, "EXT_AFTER");
        assertThat(containers).hasSize(2);
        assertEffects("EXT_BEFORE", "EXT_AFTER");
        // The next Harness learns of the move from the journal.
        stop(harness);
        startHarness();
        completeTurn(session, "EXT_AGAIN");
        assertEffects("EXT_BEFORE", "EXT_AFTER", "EXT_AGAIN");

        deleteContainer();
        close(idle);
        harness.destroy();
        assertThat(harness.waitFor(20, TimeUnit.SECONDS)).as("The Harness waits for a deleted container").isTrue();
        startHarness();
        close(session);
        assertThat(containers).hasSize(2);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(240)
    void whatADeletedContainerCutsOffCanBeCancelled() throws Exception {
        writerLease = "60s";
        boot();
        String session = openSession();
        completeTurn(session, "EXT_WRITE");
        cutOff(session, "EXT_CANCEL", () -> assertThat(events("hook.hold")).hasSize(1));
        completeTurn(session, "EXT_BEFORE");
        cutOff(session, "EXT_HOLD", () -> assertThat(events("mcp.hold")).hasSize(1));
        completeTurn(session, "EXT_AFTER");
        cutOff(session, "EXT_LONG", () -> assertThat(mount.resolve("long.pid")).isNotEmptyFile());
        completeTurn(session, "EXT_SHELL");

        assertThat(events("mcp.hold")).hasSize(1);
        assertThat(Files.readAllLines(mount.resolve("long.pid"))).hasSize(1);
        assertEffects("EXT_BEFORE", "EXT_AFTER");
        assertThat(jdbc.queryForList("SELECT execution_state FROM ma_tool_execution WHERE harness_session_id = ? ORDER BY id",
                String.class, session)).filteredOn("ABANDONED"::equals).hasSize(2);
        close(session);
        assertThat(containers).hasSize(4);
        assertThat(modelFailure.get()).isNull();
    }

    /** Deletes the container while the Turn is inside it, and cancels the Turn. */
    private void cutOff(String session, String prompt, ThrowingRunnable inside) throws Exception {
        String turn = submit(session, prompt);
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            allow(session);
            inside.run();
        });
        deleteContainer();
        api("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.cancel", "turn_id", turn), "cancel-" + prompt, 202);
        await().atMost(Duration.ofSeconds(60)).until(() -> turnStatus(session, turn), "CANCELLED"::equals);
    }
    private String startCommand(String session, String prompt, String startedFile) throws Exception {
        String turn = submit(session, prompt);
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            allow(session);
            assertThat(mount.resolve(startedFile)).isNotEmptyFile();
        });
        return turn;
    }

    private Path ledger() throws IOException {
        try (var files = Files.walk(temporary.resolve("cache/owners"))) {
            return files.filter(file -> file.getFileName().toString().matches("ledger-[0-9a-f-]+\\.json"))
                    .findFirst().orElseThrow();
        }
    }

    private void bootWithBackgroundWork() throws Exception {
        serverObserves = true;
        workerObserves = true;
        writerLease = "60s";
        boot();
    }

    private ProcessHandle startBackground(String session, String prompt) throws Exception {
        completeTurn(session, prompt);
        Path pid = mount.resolve(prompt + ".pid");
        await().atMost(Duration.ofSeconds(20)).untilAsserted(() -> assertThat(pid).isNotEmptyFile());
        return ProcessHandle.of(Long.parseLong(Files.readString(pid).trim())).orElseThrow();
    }

    /** The newest background run of the Session in this domain. */
    private JsonNode run(String session, String domain) {
        return HostedGateTestSupport.extensionRecords(jdbc, tenant, session, domain).getLast();
    }

    private String taskPath(String session, String domain) {
        String record = ManagedExtensionProjection.RECORD_BODIES.get(domain).recordId().apply(run(session, domain));
        return "/v1/agents/sessions/" + session + "/tasks/"
                + ManagedExtensionProjection.taskId(ManagedExtensionProjection.recordKey(session, domain, record));
    }

    private String taskState(String session, String domain) throws Exception {
        return api("GET", taskPath(session, domain), null, null, 200).path("state").asText();
    }

    private void awaitTask(String session, String domain, String state) {
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(taskState(session, domain)).isEqualTo(state));
    }

    /** The Session accepts a cancellation once its previous operation has ended. */
    private void cancelTask(String session, String domain) {
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() ->
                api("POST", taskPath(session, domain) + "/cancel", null, "cancel-" + session + domain, 202));
    }

    /** The saved output of the newest background Shell, line by line. */
    private List<String> output(String session) throws Exception {
        JsonNode manifest = run(session, "child_run").path("outputRef");
        var output = new ByteArrayOutputStream();
        if (!manifest.isNull()) {
            for (JsonNode content : json.readTree(resource(session, manifest.path("digest"))).path("contents")) {
                if (!"stdout".equals(content.path("streamId").asText())) {
                    continue;
                }
                for (JsonNode page : content.at("/body/pages")) {
                    for (JsonNode segment : json.readTree(resource(session, page.at("/ref/digest"))).path("segments")) {
                        output.write(resource(session, segment.path("digest")));
                    }
                }
            }
        }
        return output.toString(StandardCharsets.UTF_8).lines().toList();
    }

    private byte[] resource(String session, JsonNode digest) {
        return jdbc.queryForList("SELECT inline_bytes FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                + " AND sha256 = ? AND kind LIKE 'managed-tool-result-%'", byte[].class, tenant, session,
                digest.asText()).getFirst();
    }

    private void awaitMoreOutput(String session) throws Exception {
        int before = output(session).size();
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() ->
                assertThat(output(session)).hasSizeGreaterThan(before + 1));
    }

    /** The command counts its lines. The last one tells how it ended, unless it was cut off. */
    private void assertEveryLineOnce(String session, String end) throws Exception {
        List<String> lines = output(session);
        int counted = end == null ? lines.size() : lines.size() - 1;
        assertThat(counted).isPositive();
        assertThat(lines.subList(0, counted)).isEqualTo(
                IntStream.rangeClosed(1, counted).mapToObj(line -> "line-" + line).toList());
        if (end != null) {
            assertThat(lines.getLast()).isEqualTo(end);
        }
    }

    private void assertWork(int backgroundRuns) throws Exception {
        JsonNode work = send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port
                + "/internal/managed-ops/v1/runtime/work?provisionRequestId=" + containers.getLast()))
                .header("Authorization", "Bearer " + TOKEN), "GET", null, 200);
        assertThat(work.path("runningToolCalls").asInt()).isZero();
        assertThat(work.path("backgroundRuns").asInt()).isEqualTo(backgroundRuns);
    }

    private void restartServer() {
        spring.close();
        spring = startServer();
        jdbc = spring.getBean(JdbcTemplate.class);
    }

    private String executionState(String session) {
        return jdbc.queryForObject("SELECT execution_state FROM ma_tool_execution WHERE harness_session_id = ?"
                        + " ORDER BY id LIMIT 1",
                String.class, session);
    }

    private void awaitApproval(String session) {
        await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> assertThat(requestedActions(session)).hasSize(1));
    }

    private List<String> requestedActions(String session) {
        return jdbc.queryForList("SELECT action_id FROM ma_session_record WHERE tenant_id = ?"
                + " AND session_id = ? AND record_kind = 'ACTION' AND state = 'requested'", String.class, tenant, session);
    }

    private String openSession() throws Exception {
        if (extension == null) {
            extension = HostedGateTestSupport.publishExtension(spring, tenant, WORKSPACE, packageSource());
        }
        return api("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                "extensionPins", List.of(extension),
                "workspace", Map.of("workspace_id", WORKSPACE, "cwd_relative", ".")),
                "session-" + ++sessions, 202).path("id").asText();
    }

    private void close(String session) throws Exception {
        String route = "/v1/agents/sessions/" + session;
        String operation = api("POST", route + "/close", null, "close", 202).path("id").asText();
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> assertThat(
                api("GET", route + "/operations/" + operation, null, null, 200).path("status").asText()).isEqualTo("completed"));
        assertThat(jdbc.queryForList("SELECT DISTINCT r.session_state FROM ma_runtime_session r JOIN ma_runtime_binding b"
                + " ON b.binding_id = r.binding_id WHERE b.tenant_id = ? AND r.harness_session_id = ?",
                String.class, tenant, session)).containsExactly("RELEASED");
    }

    private void boot() throws Exception {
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
        operator("storage:register-external", Map.of("idempotencyKey", "register",
                "identity", Map.of("providerId", "external", "physicalKey", tenant, "registrationRevision", 1),
                "alias", Map.of("tenantWorkspaceId", WORKSPACE, "aliasPath", mount.toString(), "mountRoot", mount.toString(),
                        "isolationClass", "workspace")));
        operator("workspace:materialize-external", Map.of("idempotencyKey", "materialize", "registeredAliasId", WORKSPACE,
                "displayName", "External", "ownerActorId", "actor"));
        startHarness();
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
        Path source = Files.createDirectory(temporary.resolve("restart-fixture"));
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
            if (path.endsWith("provision")) {
                JsonNode boot = request.path("boot");
                String id = boot.path("provisionRequestId").asText();
                if (!containers.contains(id)) {
                    containers.add(id);
                    // The packages of an earlier container are gone with it.
                    Path cache = temporary.resolve("cache");
                    FileSystemUtils.deleteRecursively(cache);
                    Files.createDirectory(cache, OWNER_ONLY);
                    Path directory = Files.createDirectory(temporary.resolve("container-" + containers.size()), OWNER_ONLY);
                    container = directory;
                    ownerOnly(directory.resolve("boot.json"), boot);
                    var registration = ((ObjectNode) boot.path("storage").deepCopy())
                            .put("providerId", "external");
                    registration.remove("kind");
                    ownerOnly(directory.resolve("registration.json"), registration);
                    startWorker();
                }
                response.put("handle", json.convertValue(request.path("handle"), Map.class));
            } else if (terminated.containsKey(request.path("provisionRequestId").asText())) {
                response.put("state", "GONE");
                response.put("termination", terminated.get(request.path("provisionRequestId").asText()));
            } else if (worker != null && worker.isAlive()) {
                response.put("state", "RUNNING");
                response.put("endpoint", "http://127.0.0.1:" + workerPort);
                response.put("storage", Map.of("continuity", "confirms", "mountRoot", mount.toString(), "storageRef",
                        DigestUtils.sha256Hex("{\"physicalKey\":\"" + tenant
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

    private void ownerOnly(Path file, JsonNode content) throws IOException {
        Files.createFile(file, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
        Files.write(file, json.writeValueAsBytes(content));
    }

    private void startWorker() throws IOException {
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(), "managed-runtime-worker", "--container-boot",
                container.resolve("boot.json").toString(), "--port", Integer.toString(workerPort),
                "--publication-port", Integer.toString(publicationPort))
                .directory(container.toFile())
                .redirectError(temporary.resolve("worker-" + ++workerBoots + ".log").toFile());
        var env = builder.environment();
        env.clear();
        env.putAll(Map.of("PATH", System.getenv("PATH"), "HOME", container.toString()));
        if (workerObserves) {
            env.put("QWEN_MANAGED_RUNTIME_OBSERVATION", "1");
        }
        Process started = builder.start();
        assertThat(started.inputReader(StandardCharsets.UTF_8).readLine()).as("worker ready line").isNotBlank();
        worker = started;
    }

    private void killWorker() throws Exception {
        Process original = worker;
        worker = null;
        stop(original);
    }

    /** Ends every process of the container, and lets the provider confirm it. */
    private void deleteContainer() throws Exception {
        List<ProcessHandle> processes = worker.descendants().toList();
        killWorker();
        processes.forEach(ProcessHandle::destroyForcibly);
        JsonNode boot = json.readTree(container.resolve("boot.json").toFile());
        String id = boot.path("provisionRequestId").asText();
        terminated.put(id, Map.of("provisionRequestId", id, "runtimeIncarnation", boot.path("runtimeIncarnation").asText(),
                "terminationId", "termination-" + containers.size()));
    }

    private void restartWorker() throws Exception {
        Process original = worker;
        worker = null;
        original.destroy();
        assertThat(original.waitFor(20, TimeUnit.SECONDS)).isTrue();
        startWorker();
    }

    private void startHarness() throws Exception {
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
                            "EXT_LONG", "run_shell_command", "EXT_OUTLIVE", "run_shell_command",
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
                        ? "EXT_DONE_" + prompt : "EXT_FAILED " + (result == null ? "no MCP tool offered" : result.path("content")));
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

    private void completeTurn(String session, String prompt) throws Exception {
        awaitCompleted(session, submit(session, prompt), prompt);
    }

    private String submit(String session, String prompt) throws Exception {
        return api("POST", "/v1/agents/sessions/" + session + "/events", Map.of("type", "agent.session.input.message",
                "input", List.of(Map.of("type", "input_text", "text", prompt))), session + prompt, 202).path("turn_id").asText();
    }

    private void awaitCompleted(String session, String turn, String prompt) throws Exception {
        await().atMost(Duration.ofSeconds(60)).failFast(prompt + " failed, see " + temporary,
                () -> "FAILED".equals(turnStatus(session, turn))).untilAsserted(() -> allowUntilCompleted(session, turn, prompt));
        assertThat(api("GET", "/v1/agents/sessions/" + session + "/events", null, null, 200).toString())
                .contains("EXT_DONE_" + prompt);
    }

    private void allowUntilCompleted(String session, String turn, String prompt) throws Exception {
        allow(session);
        assertThat(turnStatus(session, turn)).as("%s, %s", prompt, temporary).isEqualTo("COMPLETED");
    }

    private void allow(String session) throws Exception {
        String route = "/v1/agents/sessions/" + session + "/actions/";
        for (String action : requestedActions(session)) {
            JsonNode requested = api("GET", route + action, null, null, 200);
            api("POST", route + action + "/responses", Map.of("kind", "permission", "option_id", "allow",
                    "input_revision", requested.path("input_revision").asLong(),
                    "policy_revision", requested.path("policy_revision").asText()), "allow-" + action, 202);
        }
    }

    private String turnStatus(String session, String turn) {
        return HostedGateTestSupport.turnStatus(jdbc, tenant, session, turn);
    }

    private List<JsonNode> events(String kind) throws IOException {
        return HostedGateTestSupport.evidenceEvents(evidence, kind);
    }

    private void assertEffects(String... expected) throws IOException {
        assertThat(events("mcp.effect")).extracting(event -> event.path("value").asText()).containsExactly(expected);
    }

    private void operator(String operation, Map<String, Object> body) throws Exception {
        send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/internal/managed-workspaces/v1/" + operation))
                .header("Authorization", "Bearer " + TOKEN), "POST", body, 200);
    }

    private JsonNode api(String method, String path, Object body, String key, int expected) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path)).header("X-Qwen-Actor-Id", "actor");
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        return send(request, method, body, expected);
    }

    private JsonNode send(HttpRequest.Builder request, String method, Object body, int expected) throws Exception {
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

    private static void stop(Process process) throws InterruptedException {
        if (process != null) {
            process.destroyForcibly();
            assertThat(process.waitFor(10, TimeUnit.SECONDS)).isTrue();
        }
    }
}
