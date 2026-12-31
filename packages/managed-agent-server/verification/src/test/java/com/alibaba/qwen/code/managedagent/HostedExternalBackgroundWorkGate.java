package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.fasterxml.jackson.databind.JsonNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * Background Shells and Monitors on a shared External worker outlive the server and the Harness, and end with the
 * worker that ran them (#23129). They run apart from {@link HostedExternalWorkerRestartIT} because they take minutes,
 * and the time limit of the Hosted verify step cannot grow any more.
 */
@DisabledOnOs(OS.WINDOWS)
class HostedExternalBackgroundWorkGate extends HostedExternalWorkerFixture {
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
        // A killed Harness keeps its Sessions until its boot lease of 60 s lapses.
        await().atMost(Duration.ofSeconds(120)).untilAsserted(() ->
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
}
