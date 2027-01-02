package com.alibaba.qwen.code.managedagent;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;

import java.net.URI;
import java.net.http.HttpRequest;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * Two separately registered Workspaces, whose Sessions pin an extension package, on one External worker process
 * (#23473). They run apart from {@link HostedExternalWorkerRestartIT} because the time limit of the Hosted verify step
 * cannot grow any more.
 */
@DisabledOnOs(OS.WINDOWS)
class HostedSharedExternalWorkerGate extends HostedExternalWorkerFixture {
    private static final String ATTEST = "/internal/managed-runtime/v3/attest";
    private static final String STOP = "/internal/managed-runtime/v2/publication:stop-drained";

    @Test
    @Timeout(240)
    void twoWorkspacesRunTurnsAtTheSameTimeInOneProcess() throws Exception {
        String[] sessions = open();
        long pid = worker.pid();
        String held = hold(WORKSPACE, sessions[0]);
        String other = hold(OTHER, sessions[1]);
        Files.createFile(mounts.get(OTHER).resolve("go"));
        awaitCompleted(sessions[1], other, "EXT_OUTLIVE");
        completeTurn(sessions[1], "EXT_BEFORE");
        completeTurn(sessions[1], "EXT_READ");
        assertThat(turnStatus(sessions[0], held)).isNotEqualTo("COMPLETED");
        Files.createFile(mounts.get(WORKSPACE).resolve("go"));
        awaitCompleted(sessions[0], held, "EXT_OUTLIVE");
        completeTurn(sessions[0], "EXT_READ");
        completeTurn(sessions[0], "EXT_AFTER");

        assertThat(answers(sessions[0])).contains("same file of workspace").doesNotContain("same file of other");
        assertThat(answers(sessions[1])).contains("same file of other").doesNotContain("same file of workspace");
        assertThat(mounts.get(WORKSPACE).resolve("mcp-proof.jsonl")).content().contains("EXT_AFTER").doesNotContain("EXT_BEFORE");
        assertThat(mounts.get(OTHER).resolve("mcp-proof.jsonl")).content().contains("EXT_BEFORE").doesNotContain("EXT_AFTER");
        String[] roots = {mounts.get(WORKSPACE).toString(), mounts.get(OTHER).toString()};
        assertThat(events("hook.call")).extracting(event -> event.path("cwd").asText()).containsOnly(roots);
        assertThat(events("hook.call")).allMatch(event -> event.path("cwd").equals(event.at("/input/cwd")));
        assertThat(events("mcp.start")).extracting(event -> event.path("cwd").asText()).containsExactlyInAnyOrder(roots);
        assertThat(answers(sessions[0])).contains("PARENT_" + pid);
        assertThat(answers(sessions[1])).contains("PARENT_" + pid);
        assertThat(worker.pid()).isEqualTo(pid);

        JsonNode a = slot(WORKSPACE);
        JsonNode b = slot(OTHER);
        assertThat(attest(a, a, a)).isEqualTo(200);
        assertThat(attest(a, a, b)).as("the identity of B under the lease of A").isEqualTo(409);
        assertThat(attest(a, b, b)).as("the token of A with the lease of B").isBetween(400, 499);
        assertThat(attest(a, a, ((ObjectNode) a.deepCopy()).put("workspaceGeneration", "2"))).as("stale generation").isEqualTo(409);
        assertThat(attest(a, a, ((ObjectNode) a.deepCopy()).put("mountRoot", b.path("mountRoot").asText()))).as("mount").isEqualTo(409);
        assertThat(attest(a, ((ObjectNode) a.deepCopy()).put("epoch", 99), a)).as("epoch").isBetween(400, 499);
        assertThat(registerSlot("absent")).isEqualTo(400);
        completeTurn(sessions[1], "EXT_AGAIN");
        close(sessions[0]);
        close(sessions[1]);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(240)
    void oneWorkspaceDrainsWhileTheOtherWorks() throws Exception {
        String[] sessions = open();
        long pid = worker.pid();
        completeTurn(sessions[0], "EXT_BEFORE");
        close(sessions[0]);
        String held = hold(OTHER, sessions[1]);
        JsonNode a = slot(WORKSPACE);
        assertThat(attest(a, a, a)).isEqualTo(200);
        String proof = stop(a);
        assertThat(attest(a, a, a)).as("the drained lease").isEqualTo(401);
        assertThat(stop(a)).as("a repeated stop").isEqualTo(proof);
        Files.createFile(mounts.get(OTHER).resolve("go"));
        awaitCompleted(sessions[1], held, "EXT_OUTLIVE");
        completeTurn(sessions[1], "EXT_AFTER");
        assertThat(worker.pid()).isEqualTo(pid);
        restartWorker();
        assertThat(attest(a, a, a)).as("the drained lease on a restarted worker").isEqualTo(401);
        completeTurn(sessions[1], "EXT_AGAIN");
        close(sessions[1]);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(240)
    void bothWorkspacesGoOnAfterTheProcessWasKilled() throws Exception {
        String[] sessions = open();
        completeTurn(sessions[1], "EXT_BEFORE");
        String turn = submit(sessions[0], "EXT_LONG");
        Path file = mounts.get(WORKSPACE).resolve("long.pid");
        awaitStarted(sessions[0], file);
        ProcessHandle command = ProcessHandle.of(Long.parseLong(Files.readString(file).trim())).orElseThrow();
        killWorker();
        startWorker();
        completeTurn(sessions[1], "EXT_AFTER");
        api("POST", "/v1/agents/sessions/" + sessions[0] + "/events",
                Map.of("type", "agent.session.cancel", "turn_id", turn), "cancel", 202);
        await().atMost(Duration.ofSeconds(90)).until(() -> turnStatus(sessions[0], turn), "CANCELLED"::equals);
        assertThat(command.isAlive()).isFalse();
        assertThat(jdbc.queryForList("SELECT execution_state FROM ma_tool_execution WHERE harness_session_id = ?"
                + " ORDER BY id", String.class, sessions[0])).containsExactly("SETTLED", "ABANDONED");
        completeTurn(sessions[0], "EXT_SHELL");
        assertThat(Files.readAllLines(file)).as("the command ran once").hasSize(1);
        close(sessions[0]);
        close(sessions[1]);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(240)
    void aLostAnswerAndAServerRestartAddNoSecondSlot() throws Exception {
        loseProvisionAnswer = true;
        String[] sessions = open();
        assertThat(loseProvisionAnswer).isFalse();
        long pid = worker.pid();
        restartServer();
        completeTurn(sessions[0], "EXT_BEFORE");
        completeTurn(sessions[1], "EXT_AFTER");
        assertThat(slots).hasSize(2);
        assertThat(servedSlots()).isEqualTo(2);
        assertThat(worker.pid()).isEqualTo(pid);
        close(sessions[0]);
        close(sessions[1]);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(240)
    void bothWorkspacesMoveToANewContainer() throws Exception {
        String[] sessions = open();
        completeTurn(sessions[0], "EXT_BEFORE");
        deleteContainer();
        completeTurn(sessions[0], "EXT_AFTER");
        completeTurn(sessions[1], "EXT_AGAIN");
        assertThat(containers).hasSize(2);
        assertThat(slots).hasSize(4);
        assertThat(servedSlots()).isEqualTo(2);
        assertThat(slot(OTHER).path("epoch").asInt()).isEqualTo(2);
        close(sessions[0]);
        close(sessions[1]);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(240)
    void anIdleWorkspaceIsReleasedWhileTheOtherWorks() throws Exception {
        String[] sessions = open();
        long pid = worker.pid();
        completeTurn(sessions[0], "EXT_BEFORE");
        String held = hold(OTHER, sessions[1]);
        JsonNode a = slot(WORKSPACE);
        assertThat(release(OTHER, slot(OTHER), 409).at("/error/code").asText()).isEqualTo("workspace_busy");
        assertThat(release(WORKSPACE, a, 200).path("released").asBoolean()).isTrue();
        assertThat(attest(a, a, a)).as("the released lease").isEqualTo(401);
        assertThat(servedSlots()).isEqualTo(1);

        completeTurn(sessions[0], "EXT_AFTER");
        assertThat(slot(WORKSPACE).path("epoch").asInt()).isEqualTo(2);
        release(WORKSPACE, a, 200);
        Files.createFile(mounts.get(OTHER).resolve("go"));
        awaitCompleted(sessions[1], held, "EXT_OUTLIVE");
        completeTurn(sessions[0], "EXT_AGAIN");
        assertThat(slots).hasSize(3);
        assertThat(servedSlots()).isEqualTo(2);
        assertThat(worker.pid()).isEqualTo(pid);
        close(sessions[0]);
        close(sessions[1]);
        assertThat(modelFailure.get()).isNull();
    }

    @Test
    @Timeout(240)
    void theNextTurnFinishesAReleaseThatRestartsCutOff() throws Exception {
        String[] sessions = open();
        completeTurn(sessions[0], "EXT_BEFORE");
        JsonNode a = slot(WORKSPACE);
        // The worker does not answer any more.
        assertThat(new ProcessBuilder("kill", "-STOP", Long.toString(worker.pid())).start().waitFor()).isZero();
        var request = CompletableFuture.runAsync(() -> {
            try {
                release(WORKSPACE, a, 200);
            } catch (Exception cutOff) {
                throw new CompletionException(cutOff);
            }
        });
        await().atMost(Duration.ofSeconds(20)).until(() -> jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_runtime_binding WHERE binding_state = 'DRAINING'", Integer.class), count -> count == 1);
        restartServer();
        assertThat(request).failsWithin(Duration.ofSeconds(20));
        killWorker();
        startWorker();

        completeTurn(sessions[0], "EXT_AFTER");
        assertThat(attest(a, a, a)).as("the released lease").isEqualTo(401);
        assertThat(slot(WORKSPACE).path("epoch").asInt()).isEqualTo(2);
        completeTurn(sessions[1], "EXT_AGAIN");
        assertThat(slots).hasSize(3);
        close(sessions[0]);
        close(sessions[1]);
        assertThat(modelFailure.get()).isNull();
    }

    /** What the host of the worker asks for, with the provision request that it got for the slot. */
    private JsonNode release(String workspace, JsonNode slot, int expected) throws Exception {
        return send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port
                        + "/internal/managed-workspaces/v1/workspace:release-external")).header("Authorization", "Bearer " + TOKEN),
                "POST", Map.of("workspaceId", workspace, "provisionRequestId", slot.path("provisionRequestId").asText()), expected);
    }

    private String[] open() throws Exception {
        writerLease = "60s";
        shared = true;
        boot();
        String[] sessions = {openSession(WORKSPACE), openSession(OTHER)};
        for (String workspace : List.of(WORKSPACE, OTHER)) {
            completeTurn(sessions[workspace.equals(WORKSPACE) ? 0 : 1], "EXT_WRITE");
            Files.writeString(mounts.get(workspace).resolve("same.txt"), "same file of " + workspace + "\n");
        }
        assertThat(slot(WORKSPACE).path("token")).isNotEqualTo(slot(OTHER).path("token"));
        return sessions;
    }

    private String hold(String workspace, String session) throws Exception {
        String turn = submit(session, "EXT_OUTLIVE");
        awaitStarted(session, mounts.get(workspace).resolve("outlive.txt"));
        return turn;
    }

    private void awaitStarted(String session, Path file) {
        await().atMost(Duration.ofSeconds(60)).untilAsserted(() -> {
            allow(session);
            assertThat(file).isNotEmptyFile();
        });
    }

    private String answers(String session) throws Exception {
        return api("GET", "/v1/agents/sessions/" + session + "/events", null, null, 200).toString();
    }

    private int attest(JsonNode token, JsonNode lease, JsonNode identity) throws Exception {
        ObjectNode body = json.createObjectNode().put("protocolVersion", 3).put("managedContext", "managed-context/1");
        for (String field : List.of("provisionRequestId", "tenantId", "workspaceId", "workspaceGeneration", "storageId",
                "mountRoot", "capabilityDigest", "isolationClass", "managedExtensions")) {
            body.set(field, identity.path(field));
        }
        return post(ATTEST, token.path("token").asText(), lease, body).statusCode();
    }

    private String stop(JsonNode slot) throws Exception {
        var response = post(STOP, slot.path("token").asText(), slot, Map.of("protocolVersion", 2, "channel", "all"));
        assertThat(response.statusCode()).as(response.body()).isEqualTo(200);
        assertThat(json.readTree(response.body()).path("state").asText()).as(response.body()).isEqualTo("drained");
        return json.readTree(response.body()).path("proof").toString();
    }
}
