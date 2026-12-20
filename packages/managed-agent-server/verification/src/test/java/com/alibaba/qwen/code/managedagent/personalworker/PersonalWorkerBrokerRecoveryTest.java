package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerPollCommand;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerReplyCommand;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository.ReattachResult;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository.RegisteredPersonalWorkspace;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@SpringBootTest(
        classes = ManagedAgentServerApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:pw-broker-recovery-test;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "server.address=127.0.0.1",
            "qwen.managed-agent.auth.mode=open",
            "qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
            "qwen.managed-agent.personal-worker.enabled=true",
            "qwen.managed-agent.personal-worker.min-client-version=0.31.0",
            "qwen.managed-agent.runtime-broker.enabled=true",
            "qwen.managed-agent.runtime-broker.provisioner=personal-worker",
            "qwen.managed-agent.runtime-broker.token=br-broker-token",
            "qwen.managed-agent.runtime-broker.credential-key-id=k-br",
            "qwen.managed-agent.runtime-broker.credential-key=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
            "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
            "qwen.managed-agent.harness.capability-digest=sha256:1111111111111111111111111111111111111111111111111111111111111111"
        })
class PersonalWorkerBrokerRecoveryTest {
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};

    @Autowired private ObjectMapper objectMapper;
    @Autowired private JdbcTemplate jdbc;
    @Autowired private RuntimeBindingRepository bindingRepository;
    @Autowired private RuntimeBrokerService brokerService;
    @Autowired private PersonalWorkerRecoveryService recoveryService;
    @Autowired private PersonalWorkerNodeService nodeService;
    @Autowired private PersonalWorkerWorkspaceRepository workspaceRepository;
    @Autowired private PersonalWorkerRelayService relayService;

    @Test
    void readyBindingWithUnknownExecutionBlocksBeforeAbandoningUnlikeAutoReconcile() throws Exception {
        String tenant = "tenant-br2";
        Env env = setUpWorker(tenant, "alice", "conn-br2", "boot-br2-1", "/Users/alice/br2");
        FakeWorker worker = new FakeWorker(env.auth(), "conn-br2");
        try (AutoCloseable ignored = worker.start()) {
            RuntimeSessionRecord first =
                    brokerService
                            .acquire(env.sessionId(), "rs-br2-1", "bootstrap")
                            .toCompletableFuture()
                            .get(30, TimeUnit.SECONDS);
            assertThat(first.getState()).isEqualTo(RuntimeSessionRecord.State.READY);
            String executionCallId =
                    insertUnknownExecution(
                            env,
                            first.getBindingId(),
                            first.getRuntimeGeneration(),
                            "rt-br2-old");
            // Simulate Broker restart (no in-process live Binding) while the durable binding is READY.
            clearLiveBindings();
            // Worker also restarted and its runtime table is empty.
            worker.markRestarted();
            env.heartbeat("boot-br2-2");

            assertThatThrownBy(
                            () ->
                                    brokerService
                                            .acquire(env.sessionId(), "rs-br2-2", "continuation")
                                            .toCompletableFuture()
                                            .get(20, TimeUnit.SECONDS))
                    .satisfies(
                            thrown -> {
                                Throwable root = thrown;
                                while (root.getCause() != null) {
                                    root = root.getCause();
                                }
                                assertThat(root).isInstanceOf(RuntimeBrokerException.class);
                                assertThat(((RuntimeBrokerException) root).getCode())
                                        .isEqualTo("runtime_broker_recovery_blocked");
                            });

            assertThat(
                            jdbc.queryForObject(
                                    "SELECT binding_state FROM ma_runtime_binding WHERE binding_id=?",
                                    String.class,
                                    first.getBindingId()))
                    .isEqualTo("RECOVERY_BLOCKED");
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT loss_evidence_json FROM ma_runtime_binding WHERE binding_id=?",
                                    String.class,
                                    first.getBindingId()))
                    .isNull();
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT stop_evidence_json FROM ma_runtime_binding WHERE binding_id=?",
                                    String.class,
                                    first.getBindingId()))
                    .isNull();
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT execution_state FROM ma_tool_execution WHERE execution_call_id=?",
                                    String.class,
                                    executionCallId))
                    .isEqualTo("UNKNOWN");

            ReattachResult confirmed =
                    recoveryService.confirmReattach(tenant, "alice", env.sessionId());
            assertThat(confirmed.recovered()).isTrue();
            assertThat(confirmed.releasedBindings()).isEqualTo(1);
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT execution_state FROM ma_tool_execution WHERE execution_call_id=?",
                                    String.class,
                                    executionCallId))
                    .isEqualTo("ABANDONED");
            assertThat(bindingRepository.findById(first.getBindingId()).getState())
                    .isEqualTo(RuntimeBindingRecord.State.RELEASED);
        }
    }

    @Test
    void idleWorkerRestartBetweenTurnsTransparentlyRecoversNextRuntimeSession() throws Exception {
        String tenant = "tenant-br3";
        Env env = setUpWorker(tenant, "alice", "conn-br3", "boot-br3-1", "/Users/alice/br3");
        FakeWorker worker = new FakeWorker(env.auth(), "conn-br3");
        try (AutoCloseable ignored = worker.start()) {
            RuntimeSessionRecord first =
                    brokerService
                            .acquire(env.sessionId(), "rs-br3-1", "bootstrap")
                            .toCompletableFuture()
                            .get(30, TimeUnit.SECONDS);
            assertThat(first.getState()).isEqualTo(RuntimeSessionRecord.State.READY);
            assertThat(brokerService.release(env.sessionId(), "rs-br3-1")
                            .toCompletableFuture()
                            .get(20, TimeUnit.SECONDS))
                    .isTrue();

            // Worker restarts idle (same Broker process, new worker boot identity, empty runtime map).
            worker.markRestarted();
            env.heartbeat("boot-br3-2");

            RuntimeSessionRecord second =
                    brokerService
                            .acquire(env.sessionId(), "rs-br3-2", "continuation")
                            .toCompletableFuture()
                            .get(40, TimeUnit.SECONDS);
            assertThat(second.getState()).isEqualTo(RuntimeSessionRecord.State.READY);
            assertThat(second.getRuntimeGeneration()).isGreaterThan(first.getRuntimeGeneration());
            assertThat(second.getBindingId()).isNotEqualTo(first.getBindingId());
            assertThat(brokerService.release(env.sessionId(), "rs-br3-2")
                            .toCompletableFuture()
                            .get(20, TimeUnit.SECONDS))
                    .isTrue();
        }
    }

    @Test
    void liveBrokerConfirmFailureWithUnknownExecutionBlocksInsteadOfReplacing() throws Exception {
        String tenant = "tenant-br4";
        Env env = setUpWorker(tenant, "alice", "conn-br4", "boot-br4-1", "/Users/alice/br4");
        FakeWorker worker = new FakeWorker(env.auth(), "conn-br4");
        try (AutoCloseable ignored = worker.start()) {
            RuntimeSessionRecord first =
                    brokerService
                            .acquire(env.sessionId(), "rs-br4-1", "bootstrap")
                            .toCompletableFuture()
                            .get(30, TimeUnit.SECONDS);
            assertThat(first.getState()).isEqualTo(RuntimeSessionRecord.State.READY);
            String executionCallId =
                    insertUnknownExecution(
                            env, first.getBindingId(), first.getRuntimeGeneration(), "rt-br4-old");

            // Broker keeps running and its live binding stays in memory; only the worker restarts.
            worker.markRestarted();
            env.heartbeat("boot-br4-2");

            assertThatThrownBy(
                            () ->
                                    brokerService
                                            .acquire(env.sessionId(), "rs-br4-2", "continuation")
                                            .toCompletableFuture()
                                            .get(20, TimeUnit.SECONDS))
                    .satisfies(
                            thrown -> {
                                Throwable root = thrown;
                                while (root.getCause() != null) {
                                    root = root.getCause();
                                }
                                assertThat(root).isInstanceOf(RuntimeBrokerException.class);
                                assertThat(((RuntimeBrokerException) root).getCode())
                                        .isEqualTo("runtime_broker_recovery_blocked");
                            });
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT binding_state FROM ma_runtime_binding WHERE binding_id=?",
                                    String.class,
                                    first.getBindingId()))
                    .isEqualTo("RECOVERY_BLOCKED");
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT execution_state FROM ma_tool_execution WHERE execution_call_id=?",
                                    String.class,
                                    executionCallId))
                    .isEqualTo("UNKNOWN");

            ReattachResult confirmed =
                    recoveryService.confirmReattach(tenant, "alice", env.sessionId());
            assertThat(confirmed.recovered()).isTrue();
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT execution_state FROM ma_tool_execution WHERE execution_call_id=?",
                                    String.class,
                                    executionCallId))
                    .isEqualTo("ABANDONED");
        }
    }

    private final class Env {
        private final AuthenticatedWorkerNode auth;
        private final RegisteredPersonalWorkspace workspace;
        private final String sessionId;
        private final String connectionId;
        private final String root;

        private Env(
                AuthenticatedWorkerNode auth,
                RegisteredPersonalWorkspace workspace,
                String sessionId,
                String connectionId,
                String root) {
            this.auth = auth;
            this.workspace = workspace;
            this.sessionId = sessionId;
            this.connectionId = connectionId;
            this.root = root;
        }

        AuthenticatedWorkerNode auth() {
            return auth;
        }

        String sessionId() {
            return sessionId;
        }

        void heartbeat(String bootId) {
            nodeService.recordHeartbeat(
                    auth,
                    new WorkerPollCommand(
                            connectionId,
                            bootId,
                            "host-" + connectionId,
                            1,
                            "0.31.0",
                            "darwin",
                            List.of("files/1", "fg-shell/1"),
                            List.of(root),
                            4,
                            0L));
        }
    }

    private Env setUpWorker(
            String tenant,
            String actor,
            String connectionId,
            String bootId,
            String root) {
        var enroll =
                nodeService.enrollWithToken(
                        nodeService
                                .createEnrollmentToken(tenant, actor, "Probe Worker")
                                .enrollmentToken(),
                        "Probe Worker",
                        "darwin",
                        "0.31.0",
                        1);
        AuthenticatedWorkerNode auth =
                nodeService.authenticateBearerToken(enroll.deviceToken());
        RegisteredPersonalWorkspace workspace =
                workspaceRepository.registerWorkspace(
                        tenant, actor, enroll.nodeId(), root, "Probe Repo", "darwin", "m1", "i1");
        String sessionId = UUID.randomUUID().toString();
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " creator_actor_key,"
                        + " workspace_id, workspace_generation, workspace_storage_id,"
                        + " cwd_relative, context_config_ref, context_revision,"
                        + " workspace_config_ref, workspace_policy_ref, gmt_create, gmt_modified)"
                        + " VALUES (?,?, 'qwen-code', 'ACTIVE', ?, ?, 1, ?, '.', ?, 1, ?,"
                        + " ?, 1000, 1000)",
                tenant,
                sessionId,
                actor,
                workspace.workspaceId(),
                workspace.storageId(),
                "sha256:"
                        + PersonalWorkerTokens.sha256Hex(
                                WorkspaceExecutionProfile.CONFIG_REF
                                        + "\u0000"
                                        + WorkspaceExecutionProfile.POLICY_REF),
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update(
                "INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, replay_floor_sequence, covered_sequence,"
                        + " projection_version, projection_due_at, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, 0, 1, 0, 1000)",
                tenant,
                sessionId);
        Env env = new Env(auth, workspace, sessionId, connectionId, root);
        env.heartbeat(bootId);
        return env;
    }

    private String insertUnknownExecution(
            Env env, String bindingId, long generation, String runtimeSessionId) {
        String executionCallId = "exec-br-" + UUID.randomUUID();
        String argsDigest = "sha256:" + "0".repeat(64);
        String refJson =
                "{\"sessionId\":\""
                        + runtimeSessionId
                        + "\",\"promptId\":\"turn-br\",\"callId\":\"call-br\","
                        + "\"argsDigest\":\""
                        + argsDigest
                        + "\",\"toolName\":\"run_shell_command\"}";
        jdbc.update(
                "INSERT INTO ma_tool_execution (execution_call_id, idempotency_key, binding_id,"
                        + " runtime_generation, harness_session_id, runtime_session_id,"
                        + " turn_id, tool_call_id, request_digest, reference_json,"
                        + " execution_state, last_sequence, is_cancel_requested,"
                        + " dispatch_generation, record_version)"
                        + " VALUES (?, ?, ?, ?, ?, ?, 'turn-br', 'call-br',"
                        + " ?, ?, 'UNKNOWN', 1, 0, 1, 1)",
                executionCallId,
                "idem-" + executionCallId,
                bindingId,
                generation,
                env.sessionId,
                runtimeSessionId,
                argsDigest,
                refJson);
        return executionCallId;
    }

    private void clearLiveBindings() throws Exception {
        java.lang.reflect.Field registryField =
                RuntimeBrokerService.class.getDeclaredField("bindingRegistry");
        registryField.setAccessible(true);
        Object registry = registryField.get(brokerService);
        java.lang.reflect.Field liveField =
                registry.getClass().getDeclaredField("liveBindings");
        liveField.setAccessible(true);
        ((java.util.Map<?, ?>) liveField.get(registry)).clear();
    }

    private final class FakeWorker {
        private final AuthenticatedWorkerNode auth;
        private final String connectionId;
        private final Set<String> activeRuntimes = ConcurrentHashMap.newKeySet();
        private final Map<String, String> runtimeIncarnations = new ConcurrentHashMap<>();
        private final Map<String, Map<String, Object>> bootsByProvisionRequest =
                new ConcurrentHashMap<>();
        private volatile Map<String, Object> latestBoot;
        private final ExecutorService pool = Executors.newSingleThreadExecutor();

        private FakeWorker(AuthenticatedWorkerNode auth, String connectionId) {
            this.auth = auth;
            this.connectionId = connectionId;
        }

        void markRestarted() {
            activeRuntimes.clear();
            runtimeIncarnations.clear();
        }

        AutoCloseable start() {
            AutoCloseable listener =
                    relayService.addEnqueueListener(
                            (tenant, node) -> {
                                if (!auth.tenantId().equals(tenant)
                                        || !auth.nodeId().equals(node)) {
                                    return;
                                }
                                pool.submit(this::drain);
                            });
            return () -> {
                listener.close();
                pool.shutdownNow();
            };
        }

        private void drain() {
            for (RelayRequest request : relayService.claimQueued(auth, connectionId, 16)) {
                try {
                    if (PersonalWorkerModels.KIND_PROVISION.equals(request.kind())
                            && "/provision".equals(request.path())) {
                        Map<String, Object> body =
                                objectMapper.readValue(request.bodyPayload(), MAP_TYPE);
                        @SuppressWarnings("unchecked")
                        Map<String, Object> boot =
                                new LinkedHashMap<>((Map<String, Object>) body.get("boot"));
                        bootsByProvisionRequest.put(
                                String.valueOf(boot.get("provisionRequestId")), boot);
                        latestBoot = boot;
                        String runtimeId = String.valueOf(boot.get("runtimeInstanceId"));
                        activeRuntimes.add(runtimeId);
                        runtimeIncarnations.put(
                                runtimeId, String.valueOf(boot.get("runtimeIncarnation")));
                        Map<String, Object> ready =
                                Map.of(
                                        "type", "ready",
                                        "version", 2,
                                        "managedContext", ManagedContextProtocol.PROTOCOL,
                                        "runtimeInstanceId", runtimeId,
                                        "runtimeIncarnation", boot.get("runtimeIncarnation"),
                                        "leaseId", boot.get("leaseId"),
                                        "epoch", boot.get("epoch"),
                                        "url", "http://127.0.0.1:1");
                        reply(request, 200, objectMapper.writeValueAsString(ready));
                    } else if (PersonalWorkerModels.KIND_OBSERVE.equals(request.kind())
                            && "/observe".equals(request.path())) {
                        Map<String, Object> payload =
                                objectMapper.readValue(request.bodyPayload(), MAP_TYPE);
                        String runtimeId = String.valueOf(payload.get("runtimeInstanceId"));
                        Map<String, Object> response = new LinkedHashMap<>();
                        if (activeRuntimes.contains(runtimeId)) {
                            response.put("state", "alive");
                            response.put("runtimeInstanceId", runtimeId);
                            response.put(
                                    "runtimeIncarnation",
                                    runtimeIncarnations.getOrDefault(runtimeId, ""));
                        } else {
                            response.put("state", "absent");
                            response.put("runtimeInstanceId", runtimeId);
                        }
                        reply(request, 200, objectMapper.writeValueAsString(response));
                    } else if (PersonalWorkerModels.KIND_PROBE_DIR.equals(request.kind())
                            && "/probe-directory".equals(request.path())) {
                        Map<String, Object> payload =
                                objectMapper.readValue(request.bodyPayload(), MAP_TYPE);
                        String path = String.valueOf(payload.get("path"));
                        reply(
                                request,
                                200,
                                objectMapper.writeValueAsString(
                                        Map.of(
                                                "exists", true,
                                                "isDirectory", true,
                                                "allowed", true,
                                                "canonicalPath", path)));
                    } else if (PersonalWorkerModels.KIND_OBSERVE.equals(request.kind())
                            && "/stop".equals(request.path())) {
                        Map<String, Object> payload =
                                objectMapper.readValue(request.bodyPayload(), MAP_TYPE);
                        String runtimeId = String.valueOf(payload.get("runtimeInstanceId"));
                        activeRuntimes.remove(runtimeId);
                        reply(
                                request,
                                200,
                                objectMapper.writeValueAsString(
                                        Map.of("stopped", true, "runtimeInstanceId", runtimeId)));
                    } else if (PersonalWorkerModels.KIND_RUNTIME_HTTP.equals(request.kind())) {
                        handleRuntimeHttp(request);
                    } else {
                        reply(request, 200, "{}");
                    }
                } catch (Exception error) {
                    reply(request, 500, "{}");
                }
            }
        }

        private void handleRuntimeHttp(RelayRequest request) throws Exception {
            String path = request.path();
            Map<String, Object> body =
                    request.bodyPayload() == null
                            ? Map.of()
                            : objectMapper.readValue(request.bodyPayload(), MAP_TYPE);
            if (path.equals(ProviderRuntimeProtocol.PATH)) {
                Map<String, Object> response = new LinkedHashMap<>();
                response.put("protocolVersion", 1);
                response.put("providerProtocol", ProviderRuntimeProtocol.NAME);
                response.put("session", body.get("session"));
                @SuppressWarnings("unchecked")
                Map<String, Object> operation =
                        body.get("operation") instanceof Map<?, ?> op
                                ? (Map<String, Object>) op
                                : Map.of();
                String kind = String.valueOf(operation.get("kind"));
                if ("begin-turn".equals(kind) || "confirm".equals(kind)) {
                    response.put("result", null);
                } else {
                    response.put("result", Boolean.TRUE);
                }
                reply(request, 200, objectMapper.writeValueAsString(response));
                return;
            }
            if (path.endsWith("/attest")) {
                String provId = String.valueOf(body.get("provisionRequestId"));
                Map<String, Object> boot = bootsByProvisionRequest.get(provId);
                if (boot == null) {
                    reply(request, 404, "{}");
                    return;
                }
                Map<String, Object> response = ManagedContextProtocol.attestationResponse(boot);
                reply(request, 200, objectMapper.writeValueAsString(response));
                return;
            }
            Map<String, Object> boot = latestBoot;
            if (boot == null) {
                reply(request, 409, "{}");
                return;
            }
            if (path.endsWith("/context")) {
                @SuppressWarnings("unchecked")
                Map<String, Object> binding = (Map<String, Object>) body.get("binding");
                Map<String, Object> receipt = new LinkedHashMap<>();
                receipt.put("protocolVersion", 3);
                receipt.put("managedContext", ManagedContextProtocol.PROTOCOL);
                receipt.put("operationId", body.get("operationId"));
                receipt.put("sessionId", body.get("sessionId"));
                receipt.put("runtimeInstanceId", boot.get("runtimeInstanceId"));
                receipt.put("runtimeIncarnation", boot.get("runtimeIncarnation"));
                receipt.put("epoch", boot.get("epoch"));
                receipt.put("contextDigest", body.get("contextDigest"));
                receipt.put("contextRevision", binding.get("contextRevision"));
                receipt.put("workspaceGeneration", binding.get("workspaceGeneration"));
                reply(request, 200, objectMapper.writeValueAsString(receipt));
                return;
            }
            if (path.endsWith("/activation")) {
                Map<String, Object> response = new LinkedHashMap<>(body);
                response.put("runtimeInstanceId", boot.get("runtimeInstanceId"));
                response.put("runtimeIncarnation", boot.get("runtimeIncarnation"));
                response.put("epoch", boot.get("epoch"));
                response.put("active", "activate".equals(body.get("operation")));
                reply(request, 200, objectMapper.writeValueAsString(response));
                return;
            }
            reply(request, 200, "{}");
        }

        private void reply(RelayRequest request, int status, String body) {
            relayService.reply(
                    auth,
                    request.requestId(),
                    new WorkerReplyCommand(
                            connectionId,
                            status,
                            Map.of(
                                    "content-type", "application/json",
                                    "cache-control", "no-store"),
                            body,
                            null));
        }
    }
}
