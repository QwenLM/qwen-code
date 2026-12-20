package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerPollCommand;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerReplyCommand;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository.RegisteredPersonalWorkspace;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeRequestKeys;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(
        classes = ManagedAgentServerApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:pw-recovery-probe-test;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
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
            "qwen.managed-agent.runtime-broker.token=probe-broker-token",
            "qwen.managed-agent.runtime-broker.credential-key-id=k-probe",
            "qwen.managed-agent.runtime-broker.credential-key=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
            "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
            "qwen.managed-agent.harness.capability-digest=sha256:1111111111111111111111111111111111111111111111111111111111111111"
        })
@AutoConfigureMockMvc
class PersonalWorkerRecoveryProbeTest {
    private static final String TENANT = "tenant-probe";
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};

    @Autowired private MockMvc mockMvc;
    @Autowired private ObjectMapper objectMapper;
    @Autowired private JdbcTemplate jdbc;
    @Autowired private SecretProtector secretProtector;
    @Autowired private RuntimeBindingRepository bindingRepository;
    @Autowired private PersonalWorkerNodeService nodeService;
    @Autowired private PersonalWorkerWorkspaceRepository workspaceRepository;
    @Autowired private PersonalWorkerRelayService relayService;

    private record SeededBinding(String bindingId, String runtimeInstanceId) {}

    @Test
    void failClosedProbeAndBootIdentityBindingProtectAllBlockedBindings() throws Exception {
        var aliceEnroll =
                nodeService.enrollWithToken(
                        nodeService
                                .createEnrollmentToken(TENANT, "alice", "Alice Probe")
                                .enrollmentToken(),
                        "Alice Probe",
                        "darwin",
                        "0.31.0",
                        1);
        AuthenticatedWorkerNode aliceAuth =
                nodeService.authenticateBearerToken(aliceEnroll.deviceToken());
        heartbeat(aliceAuth, "boot-probe-1");
        RegisteredPersonalWorkspace ws =
                workspaceRepository.registerWorkspace(
                        TENANT,
                        "alice",
                        aliceEnroll.nodeId(),
                        "/Users/alice/probe",
                        "Alice Probe Repo",
                        "darwin",
                        "marker-probe",
                        "idem-probe");
        String sessionId = UUID.randomUUID().toString();
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, gmt_create, gmt_modified)"
                        + " VALUES (?,?, 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1, ?,"
                        + " ?, 1000, 1000)",
                TENANT,
                sessionId,
                ws.workspaceId(),
                ws.storageId(),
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
                TENANT,
                sessionId);

        SeededBinding first =
                seedBlockedBinding(ws, aliceEnroll.nodeId(), sessionId, "iso-a", "rt-sess-a");
        SeededBinding second =
                seedBlockedBinding(ws, aliceEnroll.nodeId(), sessionId, "iso-b", "rt-sess-b");

        // 1. Device offline: fail closed with retryable error, no binding mutated.
        jdbc.update(
                "UPDATE ma_personal_worker_node SET online_state='OFFLINE'"
                        + " WHERE tenant_id=? AND node_id=?",
                TENANT,
                aliceEnroll.nodeId());
        mockMvc.perform(
                        post("/v1/agents/sessions/"
                                        + sessionId
                                        + "/recovery:confirm-personal-worker-reattach")
                                .header("X-Qwen-Tenant-Id", TENANT)
                                .header("X-Qwen-Actor-Id", "alice"))
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error.code").value("personal_worker_recovery_unverified"));
        assertBlockedUntouched(first, second, sessionId);
        heartbeat(aliceAuth, "boot-probe-1");

        // 2. Multi-binding: first binding proves absent, second still alive -> no binding confirmed.
        try (AutoCloseable observe =
                respondToObserve(
                        aliceAuth,
                        "conn-probe",
                        payload -> {
                            String runtimeId = String.valueOf(payload.get("runtimeInstanceId"));
                            boolean alive = second.runtimeInstanceId().equals(runtimeId);
                            return observeReply(
                                    "conn-probe",
                                    200,
                                    "{\"state\":\""
                                            + (alive ? "alive" : "absent")
                                            + "\",\"runtimeInstanceId\":\""
                                            + runtimeId
                                            + "\"}");
                        })) {
            mockMvc.perform(
                            post("/v1/agents/sessions/"
                                            + sessionId
                                            + "/recovery:confirm-personal-worker-reattach")
                                    .header("X-Qwen-Tenant-Id", TENANT)
                                    .header("X-Qwen-Actor-Id", "alice"))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code").value("personal_worker_runtime_still_alive"));
        }
        assertBlockedUntouched(first, second, sessionId);

        // 3. Observe error status -> retryable unverified, no binding mutated.
        try (AutoCloseable observe =
                respondToObserve(
                        aliceAuth,
                        "conn-probe",
                        payload -> observeReply("conn-probe", 503, "{}"))) {
            mockMvc.perform(
                            post("/v1/agents/sessions/"
                                            + sessionId
                                            + "/recovery:confirm-personal-worker-reattach")
                                    .header("X-Qwen-Tenant-Id", TENANT)
                                    .header("X-Qwen-Actor-Id", "alice"))
                    .andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.error.code").value("personal_worker_recovery_unverified"));
        }
        assertBlockedUntouched(first, second, sessionId);

        // 4. Absent reply for a different runtimeInstanceId is not proof -> retryable unverified.
        try (AutoCloseable observe =
                respondToObserve(
                        aliceAuth,
                        "conn-probe",
                        payload ->
                                observeReply(
                                        "conn-probe",
                                        200,
                                        "{\"state\":\"absent\",\"runtimeInstanceId\":\"wrong-runtime\"}"))) {
            mockMvc.perform(
                            post("/v1/agents/sessions/"
                                            + sessionId
                                            + "/recovery:confirm-personal-worker-reattach")
                                    .header("X-Qwen-Tenant-Id", TENANT)
                                    .header("X-Qwen-Actor-Id", "alice"))
                    .andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.error.code").value("personal_worker_recovery_unverified"));
        }
        assertBlockedUntouched(first, second, sessionId);

        // 4b. Unparseable observe body is not proof -> retryable unverified.
        try (AutoCloseable observe =
                respondToObserve(
                        aliceAuth,
                        "conn-probe",
                        payload -> observeReply("conn-probe", 200, "not-json"))) {
            mockMvc.perform(
                            post("/v1/agents/sessions/"
                                            + sessionId
                                            + "/recovery:confirm-personal-worker-reattach")
                                    .header("X-Qwen-Tenant-Id", TENANT)
                                    .header("X-Qwen-Actor-Id", "alice"))
                    .andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.error.code").value("personal_worker_recovery_unverified"));
        }
        assertBlockedUntouched(first, second, sessionId);

        // 5. Worker boot identity changes during probe -> boot-changed conflict, no binding mutated.
        AtomicBoolean changedBoot = new AtomicBoolean(false);
        try (AutoCloseable observe =
                respondToObserve(
                        aliceAuth,
                        "conn-probe",
                        payload -> {
                            if (changedBoot.compareAndSet(false, true)) {
                                jdbc.update(
                                        "UPDATE ma_personal_worker_node SET agent_boot_id=?"
                                                + " WHERE tenant_id=? AND node_id=?",
                                        "boot-probe-2",
                                        TENANT,
                                        aliceEnroll.nodeId());
                            }
                            return absentReply("conn-probe", payload);
                        })) {
            mockMvc.perform(
                            post("/v1/agents/sessions/"
                                            + sessionId
                                            + "/recovery:confirm-personal-worker-reattach")
                                    .header("X-Qwen-Tenant-Id", TENANT)
                                    .header("X-Qwen-Actor-Id", "alice"))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code").value("personal_worker_recovery_boot_changed"));
        }
        assertBlockedUntouched(first, second, sessionId);
        heartbeat(aliceAuth, "boot-probe-1");

        // 6. Both bindings verified absent under the same boot identity -> both confirmed and released.
        int released;
        try (AutoCloseable observe =
                respondToObserve(
                        aliceAuth,
                        "conn-probe",
                        payload -> absentReply("conn-probe", payload))) {
            String json =
                    mockMvc.perform(
                                    post("/v1/agents/sessions/"
                                                    + sessionId
                                                    + "/recovery:confirm-personal-worker-reattach")
                                            .header("X-Qwen-Tenant-Id", TENANT)
                                            .header("X-Qwen-Actor-Id", "alice"))
                            .andExpect(status().isOk())
                            .andExpect(jsonPath("$.recovered").value(true))
                            .andReturn()
                            .getResponse()
                            .getContentAsString();
            released =
                    ((Number) objectMapper.readValue(json, MAP_TYPE).get("releasedBindings"))
                            .intValue();
        }
        assertThat(released).isEqualTo(2);
        for (SeededBinding seeded : List.of(first, second)) {
            RuntimeBindingRecord loaded = bindingRepository.findById(seeded.bindingId());
            assertThat(loaded).isNotNull();
            assertThat(loaded.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
            assertThat(loaded.getLossEvidence()).isNotNull();
            assertThat(loaded.getStopEvidence()).isNotNull();
        }
    }

    private SeededBinding seedBlockedBinding(
            RegisteredPersonalWorkspace ws,
            String nodeId,
            String sessionId,
            String isolationKey,
            String runtimeSessionId) {
        String bindingId = "bind_" + UUID.randomUUID();
        RuntimeScope scope =
                new RuntimeScope(
                        TENANT,
                        ws.workspaceId(),
                        "1",
                        ws.canonicalRoot(),
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                        "session");
        RuntimeProvisionRequest request =
                new RuntimeProvisionRequest(
                        scope, isolationKey, RuntimeProviderKinds.PERSONAL_WORKER, ws.storageId());
        byte[] requestId = RuntimeRequestKeys.requestKey(request).getBytes(StandardCharsets.UTF_8);
        byte[] scopeId = RuntimeRequestKeys.scopeKey(scope).getBytes(StandardCharsets.UTF_8);
        RuntimeProvisionSeed seed =
                new RuntimeProvisionSeed(
                        "prov-probe-" + UUID.randomUUID(),
                        "rt-probe-" + UUID.randomUUID(),
                        "inc-probe-" + UUID.randomUUID(),
                        "lease-probe-" + UUID.randomUUID(),
                        2L,
                        "tok-probe-" + UUID.randomUUID());
        ProtectedSecret sealed =
                secretProtector.protect(
                        "runtime-provision-seed:" + RuntimeRequestKeys.valueKey(bindingId),
                        seed.encode());
        RuntimeResourceHandle handle =
                new RuntimeResourceHandle(
                        RuntimeProviderKinds.PERSONAL_WORKER,
                        1,
                        Map.of("nodeId", nodeId, "workspaceId", ws.workspaceId()));
        jdbc.update(
                "INSERT INTO ma_runtime_slot (request_id, tenant_id, workspace_id,"
                        + " workspace_generation, canonical_cwd, capability_digest,"
                        + " isolation_class, isolation_key, provisioner_kind, storage_id,"
                        + " last_generation, active_binding_id)"
                        + " VALUES (?, ?, ?, '1', ?, ?, 'session', ?, ?, ?, 1, ?)",
                requestId,
                TENANT,
                ws.workspaceId(),
                ws.canonicalRoot(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                isolationKey,
                RuntimeProviderKinds.PERSONAL_WORKER,
                ws.storageId(),
                bindingId);
        jdbc.update(
                "INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id,"
                        + " tenant_id, workspace_id, workspace_generation, canonical_cwd,"
                        + " capability_digest, isolation_class, isolation_key,"
                        + " provisioner_kind, storage_id, runtime_generation, binding_state,"
                        + " runtime_instance_id, runtime_endpoint, runtime_lease_id,"
                        + " runtime_epoch, provision_request_id,"
                        + " provision_seed_ciphertext, credential_key_id,"
                        + " resource_handle_version, resource_handle_json,"
                        + " attestation_generation, is_drain_requested, operation_generation,"
                        + " record_version, last_active_at)"
                        + " VALUES (?, ?, ?, ?, ?, '1', ?, ?, 'session', ?,"
                        + " ?, ?, 1, 'RECOVERY_BLOCKED', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 1, 1000)",
                bindingId,
                requestId,
                scopeId,
                TENANT,
                ws.workspaceId(),
                ws.canonicalRoot(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                isolationKey,
                RuntimeProviderKinds.PERSONAL_WORKER,
                ws.storageId(),
                seed.getProvisionalRuntimeId(),
                "http://127.0.0.1:1",
                seed.getLeaseId(),
                seed.getEpoch(),
                seed.getProvisionRequestId(),
                sealed.getCiphertext(),
                sealed.getKeyId().getBytes(StandardCharsets.UTF_8),
                handle.getVersion(),
                handle.toJson());
        jdbc.update(
                "INSERT INTO ma_runtime_session (scope_id, runtime_session_id, tenant_id,"
                        + " workspace_id, workspace_generation, canonical_cwd,"
                        + " capability_digest, isolation_class, harness_session_id,"
                        + " turn_kind, binding_id, runtime_generation, session_state,"
                        + " record_version, last_active_at)"
                        + " VALUES (?, ?, ?, ?, '1', ?, ?, 'session', ?,"
                        + " 'interactive', ?, 1, 'READY', 1, 1000)",
                scopeId,
                runtimeSessionId,
                TENANT,
                ws.workspaceId(),
                ws.canonicalRoot(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                sessionId,
                bindingId);
        return new SeededBinding(bindingId, seed.getProvisionalRuntimeId());
    }

    private void assertBlockedUntouched(
            SeededBinding first, SeededBinding second, String sessionId) {
        for (SeededBinding seeded : List.of(first, second)) {
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT binding_state FROM ma_runtime_binding"
                                            + " WHERE binding_id=?",
                                    String.class,
                                    seeded.bindingId()))
                    .isEqualTo("RECOVERY_BLOCKED");
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT loss_evidence_json FROM ma_runtime_binding"
                                            + " WHERE binding_id=?",
                                    String.class,
                                    seeded.bindingId()))
                    .isNull();
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT session_state FROM ma_runtime_session"
                                            + " WHERE binding_id=? AND harness_session_id=?",
                                    String.class,
                                    seeded.bindingId(),
                                    sessionId))
                    .isEqualTo("READY");
        }
    }

    private void heartbeat(AuthenticatedWorkerNode auth, String bootId) {
        nodeService.recordHeartbeat(
                auth,
                new WorkerPollCommand(
                        "conn-probe",
                        bootId,
                        "host-probe-1",
                        1,
                        "0.31.0",
                        "darwin",
                        List.of("files/1", "fg-shell/1"),
                        List.of("/Users/alice/probe"),
                        4,
                        0L));
    }

    private WorkerReplyCommand observeReply(String connId, int status, String body) {
        return new WorkerReplyCommand(
                connId, status, Map.of("content-type", "application/json"), body, null);
    }

    private WorkerReplyCommand absentReply(String connId, Map<String, Object> payload) {
        String runtimeInstanceId = String.valueOf(payload.get("runtimeInstanceId"));
        return observeReply(
                connId,
                200,
                "{\"state\":\"absent\",\"runtimeInstanceId\":\"" + runtimeInstanceId + "\"}");
    }

    private AutoCloseable respondToObserve(
            AuthenticatedWorkerNode auth,
            String connectionId,
            Function<Map<String, Object>, WorkerReplyCommand> responder) {
        ExecutorService pool = Executors.newVirtualThreadPerTaskExecutor();
        AutoCloseable listener =
                relayService.addEnqueueListener(
                        (tenant, node) -> {
                            if (!auth.tenantId().equals(tenant)
                                    || !auth.nodeId().equals(node)) {
                                return;
                            }
                            pool.submit(
                                    () -> {
                                        for (RelayRequest request :
                                                relayService.claimQueued(auth, connectionId, 4)) {
                                            if (!PersonalWorkerModels.KIND_OBSERVE.equals(
                                                            request.kind())
                                                    || !"/observe".equals(request.path())) {
                                                continue;
                                            }
                                            try {
                                                Map<String, Object> payload =
                                                        request.bodyPayload() == null
                                                                ? Map.of()
                                                                : objectMapper.readValue(
                                                                        request.bodyPayload(),
                                                                        MAP_TYPE);
                                                relayService.reply(
                                                        auth,
                                                        request.requestId(),
                                                        responder.apply(payload));
                                            } catch (Exception ignored) {
                                                // Leave un-replied to exercise failure paths.
                                            }
                                        }
                                    });
                        });
        return () -> {
            listener.close();
            pool.shutdownNow();
        };
    }
}
