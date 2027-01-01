package com.alibaba.qwen.code.managedagent;

import org.awaitility.core.ThrowingRunnable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * A shared External worker restarts in place, on its original boot document and endpoint, under a Session whose
 * extension package brings MCP and a command Hook. The next Turn must run both on the restarted worker, and the
 * Session must still close. A command on the worker also outlives a restart of the server. Once the provider confirms
 * that a container is gone for good, its Sessions go on in a new one.
 */
@DisabledOnOs(OS.WINDOWS)
class HostedExternalWorkerRestartIT extends HostedExternalWorkerFixture {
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

    private String executionState(String session) {
        return jdbc.queryForObject("SELECT execution_state FROM ma_tool_execution WHERE harness_session_id = ?"
                        + " ORDER BY id LIMIT 1",
                String.class, session);
    }
}
