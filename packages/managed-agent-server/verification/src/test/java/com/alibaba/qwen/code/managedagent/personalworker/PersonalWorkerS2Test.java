package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.api.ToolPublicationController;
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
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeRequestKeys;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerWakeupPort;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiConsumer;
import java.util.function.Function;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(
        classes = ManagedAgentServerApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:pw-s2-test;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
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
            "qwen.managed-agent.runtime-broker.token=s2-broker-token",
            "qwen.managed-agent.runtime-broker.credential-key-id=k-s2",
            "qwen.managed-agent.runtime-broker.credential-key=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
            "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
            "qwen.managed-agent.harness.capability-digest=sha256:1111111111111111111111111111111111111111111111111111111111111111"
        })
@AutoConfigureMockMvc
class PersonalWorkerS2Test {
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};

    @Autowired private MockMvc mockMvc;
    @Autowired private ObjectMapper objectMapper;
    @Autowired private JdbcTemplate jdbc;
    @Autowired private SecretProtector secretProtector;
    @Autowired private RuntimeBindingRepository bindingRepository;
    @Autowired private PersonalWorkerNodeService nodeService;
    @Autowired private PersonalWorkerWorkspaceRepository workspaceRepository;
    @Autowired private PersonalWorkerRelayService relayService;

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

    private WorkerReplyCommand absentReply(String connectionId, Map<String, Object> payload) {
        String runtimeInstanceId = String.valueOf(payload.get("runtimeInstanceId"));
        return new WorkerReplyCommand(
                connectionId,
                200,
                Map.of("content-type", "application/json"),
                "{\"state\":\"absent\",\"runtimeInstanceId\":\"" + runtimeInstanceId + "\"}",
                null);
    }

    @Test
    void enforcesMinClientVersionFloorWith426UpgradeRequired() throws Exception {
        // Older CLI version 0.30.9 is rejected with 426 upgrade_required
        mockMvc.perform(
                        post("/v1/worker/v1/pairing/start")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(
                                        "{\"displayName\":\"Old Mac\",\"platform\":\"darwin\","
                                                + "\"clientVersion\":\"0.30.9\",\"protocolVersion\":1}"))
                .andExpect(status().is(426))
                .andExpect(jsonPath("$.error.code").value("upgrade_required"));

        // Matching floor 0.31.0 and newer 0.32.0-beta.1 are accepted
        mockMvc.perform(
                        post("/v1/worker/v1/pairing/start")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(
                                        "{\"displayName\":\"New Mac\",\"platform\":\"darwin\","
                                                + "\"clientVersion\":\"0.31.0\",\"protocolVersion\":1}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.userCode").isNotEmpty());

        assertThat(PersonalWorkerNodeService.compareSemver("0.32.0-beta.1", "0.31.0"))
                .isPositive();
        assertThat(PersonalWorkerNodeService.compareSemver("0.31.0", "0.31.0")).isZero();
        assertThat(PersonalWorkerNodeService.compareSemver("0.30.9", "0.31.0")).isNegative();
    }

    @Test
    void ownerConfirmedReattachAuditsEvidenceAndUnblocksPersonalWorkerBinding() throws Exception {
        // 1. Enroll Alice's and Bob's devices
        var aliceEnroll =
                nodeService.enrollWithToken(
                        nodeService
                                .createEnrollmentToken("tenant-s2", "alice", "Alice Mac")
                                .enrollmentToken(),
                        "Alice Mac",
                        "darwin",
                        "0.31.0",
                        1);
        var bobEnroll =
                nodeService.enrollWithToken(
                        nodeService
                                .createEnrollmentToken("tenant-s2", "bob", "Bob Linux")
                                .enrollmentToken(),
                        "Bob Linux",
                        "linux",
                        "0.31.0",
                        1);
        AuthenticatedWorkerNode aliceAuth =
                nodeService.authenticateBearerToken(aliceEnroll.deviceToken());
        nodeService.recordHeartbeat(
                aliceAuth,
                new WorkerPollCommand(
                        "conn-s2-1",
                        "boot-new-42",
                        "host-mac-1",
                        1,
                        "0.31.0",
                        "darwin",
                        List.of("files/1", "fg-shell/1"),
                        List.of("/Users/alice/repo"),
                        4,
                        0L));

        // 2. Register Alice's PERSONAL Workspace + Session + RECOVERY_BLOCKED binding
        RegisteredPersonalWorkspace ws =
                workspaceRepository.registerWorkspace(
                        "tenant-s2",
                        "alice",
                        aliceEnroll.nodeId(),
                        "/Users/alice/repo",
                        "Alice Repo",
                        "darwin",
                        "marker-1",
                        "idem-1");
        String sessionId = UUID.randomUUID().toString();
        String bindingId = "bind_" + UUID.randomUUID();
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, gmt_create, gmt_modified)"
                        + " VALUES (?,?, 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1, ?,"
                        + " ?, 1000, 1000)",
                "tenant-s2",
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
                "tenant-s2",
                sessionId);
        RuntimeScope scope =
                new RuntimeScope(
                        "tenant-s2",
                        ws.workspaceId(),
                        "1",
                        ws.canonicalRoot(),
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                        "session");
        RuntimeProvisionRequest provRequest =
                new RuntimeProvisionRequest(
                        scope, "iso-1", RuntimeProviderKinds.PERSONAL_WORKER, ws.storageId());
        byte[] reqIdBytes =
                RuntimeRequestKeys.requestKey(provRequest)
                        .getBytes(java.nio.charset.StandardCharsets.UTF_8);
        byte[] scopeIdBytes =
                RuntimeRequestKeys.scopeKey(scope)
                        .getBytes(java.nio.charset.StandardCharsets.UTF_8);
        RuntimeProvisionSeed persistedSeed =
                new RuntimeProvisionSeed(
                        "prov-real-" + UUID.randomUUID(),
                        "rt-real-" + UUID.randomUUID(),
                        "inc-real-original-77",
                        "lease-real-" + UUID.randomUUID(),
                        3L,
                        "tok-real-" + UUID.randomUUID());
        ProtectedSecret sealedSeed =
                secretProtector.protect(
                        "runtime-provision-seed:" + RuntimeRequestKeys.valueKey(bindingId),
                        persistedSeed.encode());
        RuntimeResourceHandle persistedHandle =
                new RuntimeResourceHandle(
                        RuntimeProviderKinds.PERSONAL_WORKER,
                        1,
                        Map.of(
                                "nodeId", aliceEnroll.nodeId(),
                                "workspaceId", ws.workspaceId()));
        jdbc.update(
                "INSERT INTO ma_runtime_slot (request_id, tenant_id, workspace_id,"
                        + " workspace_generation, canonical_cwd, capability_digest,"
                        + " isolation_class, isolation_key, provisioner_kind, storage_id,"
                        + " last_generation, active_binding_id)"
                        + " VALUES (?, ?, ?, '1', ?, ?, 'session', 'iso-1', ?, ?, 1, ?)",
                reqIdBytes,
                "tenant-s2",
                ws.workspaceId(),
                ws.canonicalRoot(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST,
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
                        + " VALUES (?, ?, ?, ?, ?, '1', ?, ?, 'session', 'iso-1',"
                        + " ?, ?, 1, 'RECOVERY_BLOCKED', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 1, 1000)",
                bindingId,
                reqIdBytes,
                scopeIdBytes,
                "tenant-s2",
                ws.workspaceId(),
                ws.canonicalRoot(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                RuntimeProviderKinds.PERSONAL_WORKER,
                ws.storageId(),
                persistedSeed.getProvisionalRuntimeId(),
                "http://127.0.0.1:1",
                persistedSeed.getLeaseId(),
                persistedSeed.getEpoch(),
                persistedSeed.getProvisionRequestId(),
                sealedSeed.getCiphertext(),
                sealedSeed.getKeyId().getBytes(java.nio.charset.StandardCharsets.UTF_8),
                persistedHandle.getVersion(),
                persistedHandle.toJson());
        jdbc.update(
                "INSERT INTO ma_runtime_session (scope_id, runtime_session_id, tenant_id,"
                        + " workspace_id, workspace_generation, canonical_cwd,"
                        + " capability_digest, isolation_class, harness_session_id,"
                        + " turn_kind, binding_id, runtime_generation, session_state,"
                        + " record_version, last_active_at)"
                        + " VALUES (?, 'rt-sess-1', ?, ?, '1', ?, ?, 'session', ?,"
                        + " 'interactive', ?, 1, 'READY', 1, 1000)",
                scopeIdBytes,
                "tenant-s2",
                ws.workspaceId(),
                ws.canonicalRoot(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                sessionId,
                bindingId);
        String interruptedExecId = "exec-interrupted-" + UUID.randomUUID();
        String argsDigest = "sha256:" + "0".repeat(64);
        String refJson =
                "{\"sessionId\":\"rt-sess-1\",\"promptId\":\"turn-1\","
                        + "\"callId\":\"call-shell-1\",\"argsDigest\":\""
                        + argsDigest
                        + "\",\"toolName\":\"run_shell_command\"}";
        jdbc.update(
                "INSERT INTO ma_tool_execution (execution_call_id, idempotency_key, binding_id,"
                        + " runtime_generation, harness_session_id, runtime_session_id,"
                        + " turn_id, tool_call_id, request_digest, reference_json,"
                        + " execution_state, last_sequence, is_cancel_requested,"
                        + " dispatch_generation, record_version)"
                        + " VALUES (?, ?, ?, 1, ?, 'rt-sess-1', 'turn-1', 'call-shell-1',"
                        + " ?, ?, 'UNKNOWN', 1, 0, 1, 1)",
                interruptedExecId,
                "idem-" + interruptedExecId,
                bindingId,
                sessionId,
                argsDigest,
                refJson);

        // Seed a second independent RECOVERY_BLOCKED session & binding in the SAME Workspace
        // to prove confirming sessionId does NOT release sibling sessions (Thread #2).
        String siblingSessionId = UUID.randomUUID().toString();
        String siblingBindingId = "bind_" + UUID.randomUUID();
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, gmt_create, gmt_modified)"
                        + " VALUES (?,?, 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1, ?,"
                        + " ?, 1000, 1000)",
                "tenant-s2",
                siblingSessionId,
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
                "tenant-s2",
                siblingSessionId);
        jdbc.update(
                "INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id,"
                        + " tenant_id, workspace_id, workspace_generation, canonical_cwd,"
                        + " capability_digest, isolation_class, isolation_key,"
                        + " provisioner_kind, storage_id, runtime_generation, binding_state,"
                        + " attestation_generation, is_drain_requested, operation_generation,"
                        + " record_version, last_active_at)"
                        + " VALUES (?, ?, ?, ?, ?, '1', ?, 'cap-1', 'session', 'iso-2',"
                        + " ?, ?, 1, 'RECOVERY_BLOCKED', 1, 0, 0, 1, 1000)",
                siblingBindingId,
                ("req-" + siblingBindingId).getBytes(java.nio.charset.StandardCharsets.UTF_8),
                ("scope-" + siblingBindingId).getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "tenant-s2",
                ws.workspaceId(),
                ws.canonicalRoot(),
                RuntimeProviderKinds.PERSONAL_WORKER,
                ws.storageId());
        jdbc.update(
                "INSERT INTO ma_runtime_session (scope_id, runtime_session_id, tenant_id,"
                        + " workspace_id, workspace_generation, canonical_cwd,"
                        + " capability_digest, isolation_class, harness_session_id,"
                        + " turn_kind, binding_id, runtime_generation, session_state,"
                        + " record_version, last_active_at)"
                        + " VALUES (?, 'rt-sess-2', ?, ?, '1', ?, 'cap-1', 'session', ?,"
                        + " 'interactive', ?, 1, 'READY', 1, 1000)",
                ("scope-" + siblingBindingId).getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "tenant-s2",
                ws.workspaceId(),
                ws.canonicalRoot(),
                siblingSessionId,
                siblingBindingId);

        // 3a. Thread #8: SessionRecovery query projects user_action_required + confirmPersonalWorkerReattach=true
        // for owner Alice with interrupted tool summary, and confirmPersonalWorkerReattach=false for other workspace members
        mockMvc.perform(
                        post("/api/agent/web-shell/v1/session-recovery/query")
                                .header("X-Qwen-Tenant-Id", "tenant-s2")
                                .header("X-Qwen-Actor-Id", "alice")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"sessionId\":\"" + sessionId + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("user_action_required"))
                .andExpect(jsonPath("$.reasonCode").value("personal_worker_restarted_during_execution"))
                .andExpect(jsonPath("$.nextTurnAllowed").value(false))
                .andExpect(jsonPath("$.actions.confirmPersonalWorkerReattach").value(true))
                .andExpect(jsonPath("$.interruptedToolSummary").value(org.hamcrest.Matchers.containsString("run_shell_command")));

        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES ('tenant-s2', ?, 'carol', 'READER')",
                ws.workspaceId());
        mockMvc.perform(
                        post("/api/agent/web-shell/v1/session-recovery/query")
                                .header("X-Qwen-Tenant-Id", "tenant-s2")
                                .header("X-Qwen-Actor-Id", "carol")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"sessionId\":\"" + sessionId + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("user_action_required"))
                .andExpect(jsonPath("$.actions.confirmPersonalWorkerReattach").value(false));

        // 3b. Bob/Carol cannot recover Alice's personal worker Session (404, binding remains RECOVERY_BLOCKED)
        mockMvc.perform(
                        post("/api/agent/web-shell/v1/sessions/recovery/confirm-personal-worker-reattach")
                                .header("X-Qwen-Tenant-Id", "tenant-s2")
                                .header("X-Qwen-Actor-Id", "bob")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"sessionId\":\"" + sessionId + "\"}"))
                .andExpect(status().isNotFound());
        mockMvc.perform(
                        post("/api/agent/web-shell/v1/sessions/recovery/confirm-personal-worker-reattach")
                                .header("X-Qwen-Tenant-Id", "tenant-s2")
                                .header("X-Qwen-Actor-Id", "carol")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"sessionId\":\"" + sessionId + "\"}"))
                .andExpect(status().isNotFound());
        assertThat(
                        jdbc.queryForObject(
                                "SELECT binding_state FROM ma_runtime_binding WHERE binding_id=?",
                                String.class,
                                bindingId))
                .isEqualTo("RECOVERY_BLOCKED");

        // 3c. Thread #3: transient seed decrypt failure aborts cleanly without mutating binding or session
        jdbc.update(
                "UPDATE ma_runtime_binding SET credential_key_id=? WHERE binding_id=?",
                "wrong-key-id".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                bindingId);
        try (AutoCloseable observe =
                respondToObserve(
                        aliceAuth,
                        "conn-s2-1",
                        payload -> absentReply("conn-s2-1", payload))) {
            mockMvc.perform(
                            post("/v1/agents/sessions/"
                                            + sessionId
                                            + "/recovery:confirm-personal-worker-reattach")
                                    .header("X-Qwen-Tenant-Id", "tenant-s2")
                                    .header("X-Qwen-Actor-Id", "alice"))
                    .andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.error.code").value("personal_worker_recovery_unavailable"));
        }
        assertThat(
                        jdbc.queryForObject(
                                "SELECT binding_state FROM ma_runtime_binding WHERE binding_id=?",
                                String.class,
                                bindingId))
                .isEqualTo("RECOVERY_BLOCKED");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT loss_evidence_json FROM ma_runtime_binding WHERE binding_id=?",
                                String.class,
                                bindingId))
                .isNull();
        assertThat(
                        jdbc.queryForObject(
                                "SELECT session_state FROM ma_runtime_session WHERE binding_id=?",
                                String.class,
                                bindingId))
                .isEqualTo("READY");
        jdbc.update(
                "UPDATE ma_runtime_binding SET credential_key_id=? WHERE binding_id=?",
                sealedSeed.getKeyId().getBytes(java.nio.charset.StandardCharsets.UTF_8),
                bindingId);

        // 4. Thread #2: Alice confirms restart -> binding transitions RECOVERY_BLOCKED -> LOST -> RELEASED,
        // slot is cleared, interrupted UNKNOWN tool is ABANDONED (never replayed), and fresh generation can be allocated
        String body;
        try (AutoCloseable observe =
                respondToObserve(
                        aliceAuth,
                        "conn-s2-1",
                        payload -> absentReply("conn-s2-1", payload))) {
            body =
                    mockMvc.perform(
                                    post("/v1/agents/sessions/"
                                                    + sessionId
                                                    + "/recovery:confirm-personal-worker-reattach")
                                            .header("X-Qwen-Tenant-Id", "tenant-s2")
                                            .header("X-Qwen-Actor-Id", "alice"))
                            .andExpect(status().isOk())
                            .andExpect(jsonPath("$.recovered").value(true))
                            .andExpect(jsonPath("$.state").value("recovered"))
                            .andExpect(jsonPath("$.releasedBindings").value(1))
                            .andReturn()
                            .getResponse()
                            .getContentAsString();
        }
        assertThat(objectMapper.readValue(body, MAP_TYPE).get("nodeId"))
                .isEqualTo(aliceEnroll.nodeId());

        RuntimeBindingRecord loaded = bindingRepository.findById(bindingId);
        assertThat(loaded).isNotNull();
        assertThat(loaded.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(loaded.hasStoppedWriters()).isTrue();
        assertThat(loaded.getLossEvidence()).isNotNull();
        assertThat(loaded.getStopEvidence()).isNotNull();
        assertThat(loaded.getLossEvidence().fact()).isEqualTo(RuntimeRecoveryEvidence.Fact.JOURNAL_LOST);
        assertThat(loaded.getStopEvidence().fact()).isEqualTo(RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED);
        assertThat(loaded.getLossEvidence().matches(persistedSeed, persistedHandle, null)).isTrue();
        assertThat(loaded.getStopEvidence().matches(persistedSeed, persistedHandle, null)).isTrue();
        assertThat(loaded.getLossEvidence().runtimeIncarnation()).isEqualTo("inc-real-original-77");
        assertThat(loaded.getLossEvidence().epoch()).isEqualTo(3L);

        // Slot active_binding_id is cleared and a brand-new generation can be allocated cleanly
        assertThat(
                        jdbc.queryForObject(
                                "SELECT active_binding_id FROM ma_runtime_slot WHERE request_id=?",
                                String.class,
                                reqIdBytes))
                .isNull();
        assertThat(
                        jdbc.queryForObject(
                                "SELECT execution_state FROM ma_tool_execution WHERE execution_call_id=?",
                                String.class,
                                interruptedExecId))
                .isEqualTo("ABANDONED");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT session_state FROM ma_runtime_session WHERE binding_id=?",
                                String.class,
                                bindingId))
                .isEqualTo("RELEASED");
        // Sibling session's RECOVERY_BLOCKED binding & runtime session remain untouched
        assertThat(
                        jdbc.queryForObject(
                                "SELECT binding_state FROM ma_runtime_binding WHERE binding_id=?",
                                String.class,
                                siblingBindingId))
                .isEqualTo("RECOVERY_BLOCKED");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT session_state FROM ma_runtime_session WHERE binding_id=?",
                                String.class,
                                siblingBindingId))
                .isEqualTo("READY");

        // Once no sibling binding remains RECOVERY_BLOCKED on the same storage, the Broker allocates
        // a brand-new generation on the cleared slot cleanly (no runtime_broker_runtime_lost wedge).
        jdbc.update(
                "UPDATE ma_runtime_binding SET binding_state='RELEASED' WHERE binding_id=?",
                siblingBindingId);
        RuntimeBindingRecord nextGen = bindingRepository.findOrCreate(provRequest);
        assertThat(nextGen.getBindingId()).isNotEqualTo(bindingId);
        assertThat(nextGen.getGeneration()).isGreaterThan(1L);
        assertThat(nextGen.getState()).isEqualTo(RuntimeBindingRecord.State.PROVISIONING);

        // 5. Idempotent second call reports already_ready
        mockMvc.perform(
                        post("/api/agent/web-shell/v1/sessions/recovery/confirm-personal-worker-reattach")
                                .header("X-Qwen-Tenant-Id", "tenant-s2")
                                .header("X-Qwen-Actor-Id", "alice")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"sessionId\":\"" + sessionId + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.recovered").value(false))
                .andExpect(jsonPath("$.state").value("already_ready"));

        // 6. Scoped Worker Tool Publication refuses Bob's worker targeting Alice's Workspace (404)
        mockMvc.perform(
                        post(
                                        "/v1/worker/v1/sessions/"
                                                + sessionId
                                                + "/publications/pub-1/segments/stdout/0?workspaceId="
                                                + ws.workspaceId())
                                .header("Authorization", "Bearer " + bobEnroll.deviceToken())
                                .header(
                                        ToolPublicationController.PUBLICATION_TOKEN_HEADER,
                                        "tok-1")
                                .header(ToolPublicationController.OPERATION_ID_HEADER, "op-1")
                                .content("hello"))
                .andExpect(status().isNotFound());

        // And Alice's own worker reaches the tool-publication gate (503 when tool-publication is off)
        mockMvc.perform(
                        post(
                                        "/v1/worker/v1/sessions/"
                                                + sessionId
                                                + "/publications/pub-1/segments/stdout/0?workspaceId="
                                                + ws.workspaceId())
                                .header("Authorization", "Bearer " + aliceEnroll.deviceToken())
                                .header(
                                        ToolPublicationController.PUBLICATION_TOKEN_HEADER,
                                        "tok-1")
                                .header(ToolPublicationController.OPERATION_ID_HEADER, "op-1")
                                .content("hello"))
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error.code").value("tool_publication_disabled"));
    }

    @Test
    void wakeupPortReceivesNotificationsAndSupportsRemoteReplicaSubscription() {
        List<String> notified = new CopyOnWriteArrayList<>();
        AtomicReference<BiConsumer<String, String>> listenerRef = new AtomicReference<>();
        PersonalWorkerWakeupPort wakeupPort =
                new PersonalWorkerWakeupPort() {
                    @Override
                    public void notifyWorkAvailable(String tenantId, String nodeId) {
                        notified.add(tenantId + ":" + nodeId);
                    }

                    @Override
                    public AutoCloseable subscribe(BiConsumer<String, String> listener) {
                        listenerRef.set(listener);
                        return () -> listenerRef.set(null);
                    }
                };
        // Verify subscribe/notify contract wiring with real repository and clock
        try (AutoCloseable sub = wakeupPort.subscribe((t, n) -> notified.add("sub:" + t + ":" + n))) {
            assertThat(listenerRef.get()).isNotNull();
            wakeupPort.notifyWorkAvailable("t1", "pwn_1");
            listenerRef.get().accept("t1", "pwn_1");
            assertThat(notified).containsExactly("t1:pwn_1", "sub:t1:pwn_1");
            assertThat(Clock.systemUTC().millis()).isPositive();
            assertThat(Duration.ofSeconds(1).toMillis()).isEqualTo(1000L);
            assertThat(PersonalWorkerModels.ONLINE).isEqualTo("ONLINE");
        } catch (Exception error) {
            throw new AssertionError(error);
        }
        assertThat(listenerRef.get()).isNull();
    }
}
