package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.PersonalWorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.adapter.WorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.provisioning.personal.PersonalWorkerRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * True cross-process end-to-end test: real Spring Boot server with
 * {@code personal-worker} EmbeddedRuntimeBroker talking strictly over outbound
 * HTTP to a real Node.js {@code qwen worker} CLI subprocess.
 */
@SpringBootTest(
        classes = ManagedAgentServerApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:pw-real-proc;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "server.address=127.0.0.1",
            "qwen.managed-agent.auth.mode=open",
            "qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
            "qwen.managed-agent.personal-worker.enabled=true",
            "qwen.managed-agent.runtime-broker.enabled=true",
            "qwen.managed-agent.runtime-broker.provisioner=personal-worker",
            "qwen.managed-agent.runtime-broker.token=real-proc-broker-token",
            "qwen.managed-agent.runtime-broker.credential-key-id=k1",
            "qwen.managed-agent.runtime-broker.credential-key=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
            "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
            "qwen.managed-agent.harness.capability-digest=sha256:1111111111111111111111111111111111111111111111111111111111111111"
        })
class PersonalWorkerRealProcessTest {
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};

    @LocalServerPort private int port;
    @Autowired private ObjectMapper objectMapper;
    @Autowired private EmbeddedRuntimeBroker broker;
    @Autowired private RuntimeBrokerService brokerService;
    @Autowired private PersonalWorkerRelayService relayService;

    @Test
    void realNodeWorkerConnectsOutboundRegistersWorkspaceAndPassesRealManagedContextAttestation(
            @TempDir Path tempDir) throws Exception {
        Path cliEntry =
                Path.of("..", "..", "cli", "dist", "index.js").toAbsolutePath().normalize();
        Assumptions.assumeTrue(
                Files.exists(cliEntry), "Built packages/cli/dist/index.js is required");

        Path allowedRoot = Files.createDirectories(tempDir.resolve("allowed")).toRealPath();
        Path repoDir = Files.createDirectories(allowedRoot.resolve("demo-repo")).toRealPath();
        Path outsideDir = Files.createDirectories(tempDir.resolve("outside")).toRealPath();
        Path escapeLink = allowedRoot.resolve("escape-link");
        Files.createSymbolicLink(escapeLink, outsideDir);
        Path configPath = tempDir.resolve("personal-worker.json");

        String baseUrl = "http://127.0.0.1:" + port;
        HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

        // 1. Mint one-time enrollment token via WebShell API
        Map<String, Object> tokenResp =
                postWebShell(
                        http,
                        baseUrl,
                        "/api/agent/web-shell/v1/personal-workers/enrollment-tokens/create",
                        "tenant-real",
                        "alice",
                        Map.of("displayName", "Real Node Box"));
        String enrollmentToken = (String) tokenResp.get("enrollmentToken");
        assertThat(enrollmentToken).startsWith("qw_enr_");

        // 2. Run real `node packages/cli/dist/index.js worker connect` subprocess
        Process connectProc =
                new ProcessBuilder(
                                "node",
                                cliEntry.toString(),
                                "worker",
                                "connect",
                                "--server",
                                baseUrl,
                                "--token",
                                enrollmentToken,
                                "--root",
                                allowedRoot.toString(),
                                "--config",
                                configPath.toString())
                        .redirectErrorStream(true)
                        .start();
        String connectOutput =
                new String(connectProc.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertThat(connectProc.waitFor(30, TimeUnit.SECONDS))
                .as("connect output: %s", connectOutput)
                .isTrue();
        assertThat(connectProc.exitValue()).as("connect output: %s", connectOutput).isZero();
        assertThat(Files.exists(configPath)).isTrue();

        // 3. Start real `node packages/cli/dist/index.js worker start` outbound daemon subprocess
        Path workerLog = tempDir.resolve("worker.log");
        Process workerProc =
                new ProcessBuilder(
                                "node",
                                cliEntry.toString(),
                                "worker",
                                "start",
                                "--config",
                                configPath.toString())
                        .redirectErrorStream(true)
                        .redirectOutput(workerLog.toFile())
                        .start();
        try {
            // Wait until the real worker polls and flips to ONLINE
            String nodeId = waitForOnlineNode(http, baseUrl, "tenant-real", "alice", workerLog);

            // 4. Probe allowed directory -> allowed=true; probe symlink escape -> allowed=false
            Map<String, Object> okProbe =
                    postWebShell(
                            http,
                            baseUrl,
                            "/api/agent/web-shell/v1/personal-workers/check-directory",
                            "tenant-real",
                            "alice",
                            Map.of("nodeId", nodeId, "path", repoDir.toString()));
            assertThat(okProbe.get("allowed")).isEqualTo(Boolean.TRUE);
            assertThat(okProbe.get("canonicalPath")).isEqualTo(repoDir.toString());

            Map<String, Object> escapeProbe =
                    postWebShell(
                            http,
                            baseUrl,
                            "/api/agent/web-shell/v1/personal-workers/check-directory",
                            "tenant-real",
                            "alice",
                            Map.of("nodeId", nodeId, "path", escapeLink.toString()));
            assertThat(escapeProbe.get("allowed")).isEqualTo(Boolean.FALSE);
            assertThat(escapeProbe.get("reason")).isEqualTo("outside_allowed_roots");

            // 5. Register local directory as a real PERSONAL Workspace
            String sentinelText = "PERSONAL_NAT_WORKER_DISK_SENTINEL_" + UUID.randomUUID();
            Files.writeString(repoDir.resolve("hello.txt"), sentinelText, StandardCharsets.UTF_8);
            Map<String, Object> registered =
                    postWebShell(
                            http,
                            baseUrl,
                            "/api/agent/web-shell/v1/personal-workers/workspaces/register",
                            "tenant-real",
                            "alice",
                            Map.of(
                                    "nodeId", nodeId,
                                    "path", repoDir.toString(),
                                    "displayName", "Real Demo Repo"));
            String workspaceId = (String) registered.get("workspaceId");
            String storageId = (String) registered.get("storageId");
            assertThat(workspaceId).startsWith("ws_");
            assertThat(storageId).startsWith("pw_");

            // 5b. Create a real Managed Session bound to this PERSONAL Workspace and execute a real
            // file read through the REAL EmbeddedRuntimeBroker + RuntimeBrokerService +
            // WorkspaceRuntimeResolver + WorkspaceStorageGuard + JdbcWorkspaceExecutionStore +
            // WorkspaceRuntimeTransport -> live Node qwen worker subprocess (Thread #1 P0).
            Map<String, Object> createdSession =
                    postWebShell(
                            http,
                            baseUrl,
                            "/api/agent/web-shell/v1/sessions/create",
                            "tenant-real",
                            "alice",
                            Map.of(
                                    "agentId", "qwen-code",
                                    "idempotencyKey", "pw-real-sess-" + UUID.randomUUID(),
                                    "input", List.of(),
                                    "workspace", Map.of("workspaceId", workspaceId)));
            String sessionId = (String) createdSession.get("sessionId");
            assertThat(sessionId).isNotBlank();

            String runtimeSessionId = "rs-real-" + UUID.randomUUID();
            RuntimeSessionRecord acquired =
                    brokerService
                            .acquire(sessionId, runtimeSessionId, "bootstrap")
                            .toCompletableFuture()
                            .get(30, TimeUnit.SECONDS);
            assertThat(acquired.getState()).isEqualTo(RuntimeSessionRecord.State.READY);

            String readPayload =
                    "{\"toolName\":\"read_file\",\"input\":{\"file_path\":\"hello.txt\"}}";
            Map<String, Object> readRef =
                    Map.of(
                            "sessionId", runtimeSessionId,
                            "promptId", "turn-real-1",
                            "callId", "call-real-read-1",
                            "argsDigest", "sha256:" + DigestUtils.sha256Hex(readPayload));
            ToolExecutionRecord prepared =
                    brokerService
                            .prepareExecution(
                                    sessionId,
                                    runtimeSessionId,
                                    "exec-idem-" + UUID.randomUUID(),
                                    readRef)
                            .toCompletableFuture()
                            .get(20, TimeUnit.SECONDS);
            ToolExecutionRecord executed =
                    brokerService
                            .startExecution(
                                    sessionId,
                                    runtimeSessionId,
                                    prepared.getExecutionCallId(),
                                    readPayload)
                            .toCompletableFuture()
                            .get(30, TimeUnit.SECONDS);
            long execDeadline = System.currentTimeMillis() + 20_000L;
            while (!executed.isTerminal() && System.currentTimeMillis() < execDeadline) {
                Thread.sleep(100);
                executed =
                        brokerService
                                .getExecution(
                                        sessionId, runtimeSessionId, prepared.getExecutionCallId())
                                .toCompletableFuture()
                                .get(20, TimeUnit.SECONDS);
            }
            assertThat(executed.getState()).isEqualTo(ToolExecutionRecord.State.SETTLED);
            assertThat(objectMapper.writeValueAsString(executed.getResult())).contains(sentinelText);
            assertThat(
                            brokerService
                                    .release(sessionId, runtimeSessionId)
                                    .toCompletableFuture()
                                    .get(20, TimeUnit.SECONDS))
                    .isTrue();

            // 5c. Thread #3 real scenario: same Broker stays alive while the idle Node worker
            // restarts between turns (new agent boot identity, empty runtime map). The next
            // Runtime Session acquisition for the same session must verify the old lease,
            // replace the stale generation, and execute a real read_file on the restarted worker.
            workerProc.destroy();
            assertThat(workerProc.waitFor(15, TimeUnit.SECONDS)).isTrue();
            Path workerRestartLog = tempDir.resolve("worker-restart.log");
            workerProc =
                    new ProcessBuilder(
                                    "node",
                                    cliEntry.toString(),
                                    "worker",
                                    "start",
                                    "--config",
                                    configPath.toString())
                            .redirectErrorStream(true)
                            .redirectOutput(workerRestartLog.toFile())
                            .start();
            waitForRestartedWorker(http, baseUrl, nodeId, repoDir);
            String runtimeSessionIdAfterRestart = "rs-real-2-" + UUID.randomUUID();
            RuntimeSessionRecord acquiredAfterRestart =
                    brokerService
                            .acquire(sessionId, runtimeSessionIdAfterRestart, "continuation")
                            .toCompletableFuture()
                            .get(60, TimeUnit.SECONDS);
            assertThat(acquiredAfterRestart.getState())
                    .isEqualTo(RuntimeSessionRecord.State.READY);
            assertThat(acquiredAfterRestart.getRuntimeGeneration())
                    .isGreaterThan(acquired.getRuntimeGeneration());
            assertThat(acquiredAfterRestart.getBindingId())
                    .isNotEqualTo(acquired.getBindingId());

            String readPayloadAfterRestart =
                    "{\"toolName\":\"read_file\",\"input\":{\"file_path\":\"hello.txt\"}}";
            Map<String, Object> readRefAfterRestart =
                    Map.of(
                            "sessionId", runtimeSessionIdAfterRestart,
                            "promptId", "turn-real-2",
                            "callId", "call-real-read-2",
                            "argsDigest",
                                    "sha256:" + DigestUtils.sha256Hex(readPayloadAfterRestart));
            ToolExecutionRecord preparedAfterRestart =
                    brokerService
                            .prepareExecution(
                                    sessionId,
                                    runtimeSessionIdAfterRestart,
                                    "exec-idem-" + UUID.randomUUID(),
                                    readRefAfterRestart)
                            .toCompletableFuture()
                            .get(20, TimeUnit.SECONDS);
            ToolExecutionRecord executedAfterRestart =
                    brokerService
                            .startExecution(
                                    sessionId,
                                    runtimeSessionIdAfterRestart,
                                    preparedAfterRestart.getExecutionCallId(),
                                    readPayloadAfterRestart)
                            .toCompletableFuture()
                            .get(30, TimeUnit.SECONDS);
            long restartExecDeadline = System.currentTimeMillis() + 20_000L;
            while (!executedAfterRestart.isTerminal()
                    && System.currentTimeMillis() < restartExecDeadline) {
                Thread.sleep(100);
                executedAfterRestart =
                        brokerService
                                .getExecution(
                                        sessionId,
                                        runtimeSessionIdAfterRestart,
                                        preparedAfterRestart.getExecutionCallId())
                                .toCompletableFuture()
                                .get(20, TimeUnit.SECONDS);
            }
            assertThat(executedAfterRestart.getState())
                    .isEqualTo(ToolExecutionRecord.State.SETTLED);
            assertThat(objectMapper.writeValueAsString(executedAfterRestart.getResult()))
                    .contains(sentinelText);
            assertThat(
                            brokerService
                                    .release(sessionId, runtimeSessionIdAfterRestart)
                                    .toCompletableFuture()
                                    .get(20, TimeUnit.SECONDS))
                    .isTrue();

            // 6. Provision & attest a REAL managed-context/1 worker inside the live Node subprocess!
            RuntimeScope scope =
                    new RuntimeScope(
                            "tenant-real",
                            workspaceId,
                            "1",
                            repoDir.toString(),
                            WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                            "session");
            RuntimeProvisionRequest provReq =
                    new RuntimeProvisionRequest(
                            scope, "iso-real-1", RuntimeProviderKinds.PERSONAL_WORKER, storageId);
            RuntimeProvisionSeed seed =
                    new RuntimeProvisionSeed(
                            "prov-" + UUID.randomUUID(),
                            "rt-" + UUID.randomUUID(),
                            "inc-" + UUID.randomUUID(),
                            "lease-" + UUID.randomUUID(),
                            1L,
                            "tok-" + UUID.randomUUID());

            assertThat(broker.isEnabled()).isTrue();
            try (PersonalWorkerHttpAdapter pwAdapter =
                    new PersonalWorkerHttpAdapter(
                            WorkerHttpAdapter.fromHttpClient(http), relayService)) {
                HttpRuntimeTransport transport = new HttpRuntimeTransport(pwAdapter);
                PersonalWorkerRuntimeProvisioner provisioner =
                        new PersonalWorkerRuntimeProvisioner(relayService, transport, pwAdapter);
                try {
                    RuntimeLease lease =
                            provisioner
                                    .provision(provReq, seed)
                                    .toCompletableFuture()
                                    .get(20, TimeUnit.SECONDS);
                    assertThat(lease.getRuntimeInstanceId())
                            .isEqualTo(seed.getProvisionalRuntimeId());

                    RuntimeAttestation attested =
                            transport
                                    .attest(lease, provReq, seed)
                                    .toCompletableFuture()
                                    .get(20, TimeUnit.SECONDS);
                    assertThat(attested.getRuntimeInstanceId())
                            .isEqualTo(seed.getProvisionalRuntimeId());
                    assertThat(attested.getLeaseId()).isEqualTo(seed.getLeaseId());
                    assertThat(attested.getEpoch()).isEqualTo(1L);
                } finally {
                    provisioner.close();
                }
            }

            // 7. Revoke the device -> live outbound Node worker receives 401 and terminates cleanly!
            postWebShell(
                    http,
                    baseUrl,
                    "/api/agent/web-shell/v1/personal-workers/revoke",
                    "tenant-real",
                    "alice",
                    Map.of("nodeId", nodeId));
            assertThat(workerProc.waitFor(30, TimeUnit.SECONDS))
                    .as("worker should exit on revocation; log: %s", Files.readString(workerLog))
                    .isTrue();
            assertThat(workerProc.exitValue()).isNotZero();
        } finally {
            if (workerProc.isAlive()) {
                workerProc.destroyForcibly();
                workerProc.waitFor(5, TimeUnit.SECONDS);
            }
        }
    }

    private void waitForRestartedWorker(
            HttpClient http, String baseUrl, String nodeId, Path repoDir) throws Exception {
        long deadline = System.currentTimeMillis() + 20_000L;
        Throwable last = null;
        while (System.currentTimeMillis() < deadline) {
            try {
                Map<String, Object> probe =
                        postWebShell(
                                http,
                                baseUrl,
                                "/api/agent/web-shell/v1/personal-workers/check-directory",
                                "tenant-real",
                                "alice",
                                Map.of("nodeId", nodeId, "path", repoDir.toString()));
                if (Boolean.TRUE.equals(probe.get("allowed"))) {
                    return;
                }
            } catch (Throwable error) {
                last = error;
            }
            Thread.sleep(200);
        }
        throw new AssertionError("Restarted real Node worker never responded to directory probe", last);
    }

    @SuppressWarnings("unchecked")
    private String waitForOnlineNode(
            HttpClient http, String baseUrl, String tenantId, String actorId, Path workerLog)
            throws Exception {
        long deadline = System.currentTimeMillis() + 20_000L;
        while (System.currentTimeMillis() < deadline) {
            Map<String, Object> listed =
                    postWebShell(
                            http,
                            baseUrl,
                            "/api/agent/web-shell/v1/personal-workers/list",
                            tenantId,
                            actorId,
                            Map.of());
            List<Map<String, Object>> nodes = (List<Map<String, Object>>) listed.get("nodes");
            if (nodes != null && !nodes.isEmpty()) {
                Map<String, Object> node = nodes.getFirst();
                if ("ONLINE".equals(node.get("onlineState"))) {
                    return (String) node.get("nodeId");
                }
            }
            Thread.sleep(200);
        }
        String logContent = Files.exists(workerLog) ? Files.readString(workerLog) : "(empty)";
        throw new AssertionError("Personal worker never became ONLINE; log:\n" + logContent);
    }

    private Map<String, Object> postWebShell(
            HttpClient http,
            String baseUrl,
            String path,
            String tenantId,
            String actorId,
            Map<String, Object> body)
            throws Exception {
        HttpRequest req =
                HttpRequest.newBuilder(URI.create(baseUrl + path))
                        .timeout(Duration.ofSeconds(20))
                        .header("Content-Type", "application/json")
                        .header("X-Qwen-Tenant-Id", tenantId)
                        .header("X-Qwen-Actor-Id", actorId)
                        .header("Idempotency-Key", "idem-" + UUID.randomUUID())
                        .POST(HttpRequest.BodyPublishers.ofString(objectMapper.writeValueAsString(body)))
                        .build();
        HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
        assertThat(resp.statusCode())
                .as("POST %s returned %d: %s", path, resp.statusCode(), resp.body())
                .isBetween(200, 202);
        return objectMapper.readValue(resp.body(), MAP_TYPE);
    }
}
