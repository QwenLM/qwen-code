package com.alibaba.qwen.code.managedagent.external;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeBackendSelection;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.security.Principal;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * End-to-end H2 verification of Step 1:
 * <ol>
 *   <li>Single-actor private {@code EXTERNAL} workspace isolation in
 *       {@code registration_json} (zero DDL), with non-owner access folded to 404.</li>
 *   <li>Companion coexistence of {@code external-workspace} alongside
 *       {@code local-process} with fail-closed routing when disabled.</li>
 *   <li>Dual-gated owner-confirmed loss recovery ({@code confirm-reattach}),
 *       atomic {@code READY -> RECOVERY_BLOCKED} fencing against active/UNKNOWN
 *       executions, durable {@code loss_evidence_json} + {@code ma_operation}
 *       persistence, and idempotent replay.</li>
 * </ol>
 */
@SpringBootTest(
        classes = ManagedAgentServerApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "server.address=127.0.0.1",
            "spring.datasource.url=jdbc:h2:mem:ext-companion-s1;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "qwen.managed-agent.auth.mode=open",
            "qwen.managed-agent.runtime-broker.enabled=true",
            "qwen.managed-agent.runtime-broker.provisioner=local-process",
            "qwen.managed-agent.runtime-broker.external-workspace-companion-enabled=true",
            "qwen.managed-agent.runtime-broker.external-provider-id=worker-gateway",
            "qwen.managed-agent.runtime-broker.external-web-terminal=true",
            "qwen.managed-agent.runtime-broker.external-owner-recovery-enabled=true",
            "qwen.managed-agent.runtime-broker.web-terminal=false",
            "qwen.managed-agent.runtime-broker.state-directory=/tmp/ext-companion-s1-broker-state",
            "qwen.managed-agent.runtime-broker.workspace-cwd=/var/tmp",
            "qwen.managed-agent.runtime-broker.node-executable=/bin/sh",
            "qwen.managed-agent.runtime-broker.worker-entry=/tmp/ext-companion-s1-worker.js",
            "qwen.managed-agent.runtime-broker.token=companion-broker-token",
            "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
            "qwen.managed-agent.runtime-broker.credential-key-id=k-companion",
            "qwen.managed-agent.runtime-broker.credential-key=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
            "qwen.managed-agent.harness.capability-digest=sha256:1111111111111111111111111111111111111111111111111111111111111111"
        })
@AutoConfigureMockMvc
@Import(ExternalWorkspaceCompanionIntegrationTest.CompanionClientConfig.class)
class ExternalWorkspaceCompanionIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @TestConfiguration
    static class CompanionClientConfig {
        @Bean
        ExternalRuntimeClient externalRuntimeClient() {
            return mock(ExternalRuntimeClient.class);
        }
    }

    @Autowired private MockMvc mvc;
    @Autowired private ExternalStorageRegistrationStore registrations;
    @Autowired private ExternalWorkspaceMaterializationStore materializations;
    @Autowired private JdbcManagedWorkspaceRegistry workspaces;
    @Autowired private EmbeddedRuntimeBroker embeddedBroker;
    @Autowired private WorkspaceRuntimeResolver resolver;
    @Autowired private RuntimeBindingRepository bindingRepository;
    @Autowired private ToolExecutionRepository executionRepository;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    @Qualifier("managedAgentTransactionManager")
    private PlatformTransactionManager transactionManager;

    @Test
    void backendSelectionSupportsCompanionAndRejectsIncompatibleCombinations() {
        ManagedAgentProperties companion = new ManagedAgentProperties();
        companion.getRuntimeBroker().setEnabled(true);
        companion.getRuntimeBroker().setProvisioner(RuntimeProviderKinds.LOCAL_PROCESS);
        companion.getRuntimeBroker().setExternalWorkspaceCompanionEnabled(true);
        RuntimeBackendSelection selected = RuntimeBackendSelection.from(companion);
        assertThat(selected.kinds()).containsExactlyInAnyOrder(
                RuntimeProviderKinds.LOCAL_PROCESS, RuntimeProviderKinds.EXTERNAL_WORKSPACE);

        ManagedAgentProperties invalidScratch = new ManagedAgentProperties();
        invalidScratch.getRuntimeBroker().setEnabled(true);
        invalidScratch.getRuntimeBroker().setProvisioner(RuntimeProviderKinds.EXTERNAL_SCRATCH);
        invalidScratch.getRuntimeBroker().setExternalWorkspaceCompanionEnabled(true);
        assertThatThrownBy(() -> RuntimeBackendSelection.from(invalidScratch))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("companion");

        // EmbeddedRuntimeBroker booted cleanly with local-process primary + external-workspace companion.
        assertThat(embeddedBroker.externalOwnerLossDeclarer()).isNotNull();
    }

    @Test
    void privateExternalWorkspaceRejectsInvalidConfigCrossActorMaterializeAndFoldsReadsTo404()
            throws Exception {
        // ownerSelfRecovery=true without privateOwnerActorId is rejected at contract construction.
        assertThatThrownBy(() -> new StorageAlias(
                "ws-invalid", "/personal/ws-invalid", "/personal/ws-invalid",
                "session", null, Boolean.TRUE))
                .isInstanceOf(IllegalArgumentException.class);

        // Decode rejects unknown keys or wrong types.
        assertThatThrownBy(() -> ExternalStorageRegistry.decodeRegistration(
                "{\"identity\":{\"providerId\":\"worker-gateway\",\"physicalKey\":\"pk1\","
                        + "\"registrationRevision\":1},"
                        + "\"alias\":{\"tenantWorkspaceId\":\"ws1\",\"aliasPath\":\"/a\","
                        + "\"mountRoot\":\"/a\",\"ownerSelfRecovery\":\"yes\"}}"))
                .isInstanceOf(IllegalArgumentException.class);

        String tenant = UUID.randomUUID().toString();
        String wsId = "ws-priv-" + UUID.randomUUID().toString().substring(0, 8);
        ExternalStorageRegistration reg = new ExternalStorageRegistration(
                new ExternalStorageIdentity("worker-gateway", "pk-" + wsId, 1L),
                new StorageAlias(wsId, "/personal/" + wsId, "/personal/" + wsId,
                        "session", "alice", Boolean.TRUE));
        registrations.registerExternalStorage(tenant, "idem-reg-" + wsId, reg);

        // Materializing for another actor fails closed (409 external_workspace_conflict).
        assertThatThrownBy(() -> materializations.materialize(
                tenant, wsId, "Alice Laptop", "bob", "idem-mat-bob-" + wsId, List.of()))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(ex -> assertThat(((RuntimeBrokerException) ex).getStatusCode()).isEqualTo(409));

        // Materializing for alice succeeds.
        materializations.materialize(tenant, wsId, "Alice Laptop", "alice", "idem-mat-alice-" + wsId, List.of());

        // Simulate an out-of-band DB grant for bob on alice's private external workspace.
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, ?, ?, 'OWNER')",
                tenant, wsId, "bob".getBytes(StandardCharsets.UTF_8));

        // Bob is still completely blocked across every registry surface (404 / NONE / invisible).
        assertThat(workspaces.accessOf(tenant, "bob", wsId)).isEqualTo(WorkspaceAccess.NONE);
        assertThat(workspaces.findReadable(tenant, "bob", wsId)).isNull();
        assertThat(workspaces.listReadable(tenant, "bob", "", 50))
                .noneMatch(summary -> wsId.equals(summary.workspaceId()));
        assertThat(workspaces.findReadable(tenant, "bob", List.of(wsId))).doesNotContainKey(wsId);

        TransactionTemplate tx = new TransactionTemplate(transactionManager);
        assertThatThrownBy(() -> tx.execute(s -> workspaces.resolveForCreation(
                tenant, "bob", new WorkspaceSelection(wsId, "."))))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(ex -> assertThat(((ManagedAgentException) ex).getStatus()).isEqualTo(404));

        // Alice retains full access.
        assertThat(workspaces.accessOf(tenant, "alice", wsId)).isEqualTo(WorkspaceAccess.OWNER);
        assertThat(workspaces.findReadable(tenant, "alice", wsId)).isNotNull();

        // Insert a session owned by alice and verify Bob gets 404 on public & WebShell recovery routes.
        String sessionId = insertExternalSession(tenant, wsId, "alice", WorkspaceToolProfiles.EXTERNAL_SHELL);
        mvc.perform(get("/v1/agents/sessions/{id}/recovery", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "bob")))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));

        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "bob-confirm-1")
                        .principal(actor(tenant, "bob"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"unauthorized\"}"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));

        mvc.perform(post("/api/agent/web-shell/v1/session-recovery/confirm-reattach")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "bob"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + sessionId
                                + "\",\"idempotencyKey\":\"bob-ws-confirm-1\"}"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));

        // Raw-SQL listings (session list, title/content search, schedule list)
        // must hide the private workspace from bob despite his out-of-band grant.
        jdbc.update("UPDATE ma_session SET title = ? WHERE tenant_id = ? AND session_id = ?",
                "Alice Private Secret Plan", tenant, sessionId);
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type,"
                        + " item_role, item_status, attributes_json, first_sequence, last_sequence,"
                        + " gmt_create, gmt_modified, parts_json)"
                        + " VALUES (?, ?, 'item-1', 'turn-1', 'message', 'assistant', 'completed',"
                        + " '{}', 0, 0, 1000, 1000, ?)",
                tenant, sessionId, "[{\"type\":\"text\",\"text\":\"private-needle-7c41\"}]");
        String scheduleId = "auto-" + UUID.randomUUID().toString().substring(0, 8);
        jdbc.update("INSERT INTO ma_schedule (tenant_id, schedule_id, session_id, workspace_id, actor_id,"
                        + " record_revision, definition_revision, definition_digest, goal, cron, timezone,"
                        + " session_mode, overlap, catch_up, is_enabled, state, armed_at, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, 'alice', 1, 1, 'digest', 'Goal', '* * * * *', 'UTC',"
                        + " 'default', 'allow', 'none', TRUE, 'live', 0, 1000, 1000)",
                tenant, scheduleId, sessionId, wsId);

        mvc.perform(post("/api/agent/web-shell/v1/sessions/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "bob"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"limit\":20}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data").isEmpty());
        mvc.perform(post("/api/agent/web-shell/v1/sessions/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"limit\":20}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].sessionId").value(sessionId));
        mvc.perform(post("/api/agent/web-shell/v1/sessions/search")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "bob"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"query\":\"Private Secret\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data").isEmpty());
        mvc.perform(post("/api/agent/web-shell/v1/sessions/search")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "bob"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"query\":\"private-needle-7c41\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data").isEmpty());
        mvc.perform(post("/api/agent/web-shell/v1/sessions/search")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"query\":\"Private Secret\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].session.sessionId").value(sessionId));
        mvc.perform(get("/v1/agent-automations")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "bob")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data").isEmpty());
        mvc.perform(get("/v1/agent-automations")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "alice")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].id").value(scheduleId));
    }

    @Test
    void confirmReattachEnforcesDualGateAtomicFenceEvidenceAndIdempotentReplay() throws Exception {
        String tenant = UUID.randomUUID().toString();

        // 1. Ordinary enterprise external workspace (no privateOwnerActorId / no ownerSelfRecovery)
        //    is refused with 409 even when deployment flag external-owner-recovery-enabled=true.
        String enterpriseWs = "ws-ent-" + UUID.randomUUID().toString().substring(0, 8);
        registrations.registerExternalStorage(tenant, "idem-ent-" + enterpriseWs,
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + enterpriseWs, 1L),
                        new StorageAlias(enterpriseWs, "/enterprise/" + enterpriseWs,
                                "/enterprise/" + enterpriseWs, "session")));
        materializations.materialize(tenant, enterpriseWs, "Enterprise", "alice",
                "idem-ent-mat-" + enterpriseWs, List.of());
        String enterpriseSession = insertExternalSession(
                tenant, enterpriseWs, "alice", WorkspaceToolProfiles.EXTERNAL_SHELL);

        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", enterpriseSession)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "ent-confirm-1")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"should fail\"}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("external_owner_recovery_unavailable"));

        // 2. Private external workspace WITHOUT ownerSelfRecovery=true is ALSO refused 409.
        String optOutWs = "ws-optout-" + UUID.randomUUID().toString().substring(0, 8);
        registrations.registerExternalStorage(tenant, "idem-optout-" + optOutWs,
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + optOutWs, 1L),
                        new StorageAlias(optOutWs, "/personal/" + optOutWs,
                                "/personal/" + optOutWs, "session", "alice", Boolean.FALSE)));
        materializations.materialize(tenant, optOutWs, "OptOut", "alice",
                "idem-optout-mat-" + optOutWs, List.of());
        String optOutSession = insertExternalSession(
                tenant, optOutWs, "alice", WorkspaceToolProfiles.EXTERNAL_SHELL);
        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", optOutSession)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "optout-confirm-1")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("external_owner_recovery_unavailable"));

        // 3. Eligible private external workspace WITH ownerSelfRecovery=true:
        String wsId = "ws-rec-" + UUID.randomUUID().toString().substring(0, 8);
        registrations.registerExternalStorage(tenant, "idem-rec-" + wsId,
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + wsId, 1L),
                        new StorageAlias(wsId, "/personal/" + wsId,
                                "/personal/" + wsId, "session", "alice", Boolean.TRUE)));
        materializations.materialize(tenant, wsId, "Recoverable Laptop", "alice",
                "idem-rec-mat-" + wsId, List.of());
        String sessionId = insertExternalSession(
                tenant, wsId, "alice", WorkspaceToolProfiles.EXTERNAL_SHELL);

        // Create a READY external-workspace binding and an unsettled UNKNOWN tool execution.
        RuntimeBindingRecord ready = insertReadyExternalBinding(tenant, sessionId, wsId);
        String unknownDigest = "sha256:" + "a".repeat(64);
        String rtSessionId = "rt-sess-" + wsId;
        String execId = "exec-unknown-" + UUID.randomUUID().toString().substring(0, 8);
        executionRepository.findOrCreate(new ToolExecutionRecord(
                execId,
                "idem-exec-unknown-" + UUID.randomUUID().toString().substring(0, 8),
                ready.getBindingId(), ready.getGeneration(),
                sessionId, rtSessionId, "turn-1", "call-unknown-1",
                unknownDigest,
                Map.of("sessionId", rtSessionId, "promptId", "turn-1",
                        "callId", "call-unknown-1", "argsDigest", unknownDigest),
                ToolExecutionRecord.State.PREPARED,
                null, null, 0L, false, null, null, 0L, 0L, null));
        jdbc.update("UPDATE ma_tool_execution SET execution_state = 'UNKNOWN'"
                + " WHERE execution_call_id = ?", execId);
        ToolExecutionRecord unknownExec = executionRepository.findByExecutionCallId(execId);
        assertThat(unknownExec.getState()).isEqualTo(ToolExecutionRecord.State.UNKNOWN);

        // Calling confirm-reattach while UNKNOWN execution exists:
        // MUST fence READY -> RECOVERY_BLOCKED first and refuse 409 without marking LOST.
        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "fence-check-1")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"laptop rebooted\"}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("external_owner_recovery_active_execution"));

        RuntimeBindingRecord fenced = bindingRepository.findById(ready.getBindingId());
        assertThat(fenced.getState()).isEqualTo(RuntimeBindingRecord.State.RECOVERY_BLOCKED);
        assertThat(fenced.getLossEvidence()).isNull();

        // Session recovery query now advertises actions.confirmReattach=true for alice.
        mvc.perform(get("/v1/agents/sessions/{id}/recovery", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "alice")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.actions.confirmReattach").value(true));

        // Settle the model tool execution, but leave an interactive Web Terminal PTY hold
        // (PREPARED terminal-attach:*:process) behind to simulate a laptop crash with an open PTY.
        executionRepository.resolveUnknown(unknownExec,
                Map.of("executionStatus", "cancelled"), Instant.now());
        String ptyHoldId = "terminal-attach:" + "0".repeat(64) + ":process";
        String ptyDigest = "sha256:" + "c".repeat(64);
        executionRepository.findOrCreate(new ToolExecutionRecord(
                ptyHoldId,
                "idem-pty-hold-" + UUID.randomUUID().toString().substring(0, 8),
                ready.getBindingId(), ready.getGeneration(),
                sessionId, rtSessionId, sessionId, "term-e2e-1",
                ptyDigest,
                Map.of("sessionId", rtSessionId, "promptId", sessionId,
                        "callId", "term-e2e-1", "argsDigest", ptyDigest),
                ToolExecutionRecord.State.PREPARED,
                null, null, 0L, false, null, null, 0L, 0L, null));

        String firstBody = mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "confirm-key-1")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"laptop rebooted\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("X-Qwen-Idempotent-Replay", "false"))
                .andExpect(jsonPath("$.state").value("reattached"))
                .andExpect(jsonPath("$.replayed").value(false))
                .andExpect(jsonPath("$.clearedBindingIds[0]").value(ready.getBindingId()))
                .andReturn().getResponse().getContentAsString();
        JsonNode firstJson = JSON.readTree(firstBody);
        String operationId = firstJson.path("operationId").asText();

        // Binding is now retired (RELEASED) with persisted loss_evidence_json & stop_evidence_json,
        // the leftover interactive PTY hold is ABANDONED, and slot active_binding_id is cleared.
        RuntimeBindingRecord retired = bindingRepository.findById(ready.getBindingId());
        assertThat(retired.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(retired.getLossEvidence()).isNotNull();
        assertThat(retired.getLossEvidence().source()).isEqualTo("owner-confirmed-reattach");
        assertThat(retired.hasStoppedWriters()).isTrue();
        assertThat(executionRepository.findByExecutionCallId(ptyHoldId).getState())
                .isEqualTo(ToolExecutionRecord.State.ABANDONED);

        List<String> slotActive = jdbc.queryForList(
                "SELECT active_binding_id FROM ma_runtime_slot WHERE active_binding_id = ?",
                String.class, ready.getBindingId());
        assertThat(slotActive).isEmpty();

        // Durable ma_operation audit row exists (zero DDL).
        Integer opCount = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_operation WHERE operation_id = ?"
                        + " AND operation_kind = 'WORKSPACE_RECOVERY'"
                        + " AND target_kind = 'EXTERNAL_OWNER_REATTACH' AND state = 'COMPLETED'",
                Integer.class, operationId);
        assertThat(opCount).isEqualTo(1);

        // Idempotent replay with same key & reason returns exact same operationId with replayed=true.
        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "confirm-key-1")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"laptop rebooted\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("X-Qwen-Idempotent-Replay", "true"))
                .andExpect(jsonPath("$.operationId").value(operationId))
                .andExpect(jsonPath("$.replayed").value(true));

        // Same key with different reason returns 409 idempotency_conflict.
        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "confirm-key-1")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"different reason\"}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("idempotency_conflict"));

        // Fresh key via WebShell endpoint reports already_clear cleanly.
        mvc.perform(post("/api/agent/web-shell/v1/session-recovery/confirm-reattach")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + sessionId
                                + "\",\"idempotencyKey\":\"ws-confirm-key-2\","
                                + "\"reason\":\"verify clear\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("X-Qwen-Idempotent-Replay", "false"))
                .andExpect(jsonPath("$.state").value("already_clear"))
                .andExpect(jsonPath("$.clearedBindingIds").isEmpty());
    }

    @Test
    void disabledCompanionFailsClosedWithoutFallingBackToLocalProcess() {
        String tenant = UUID.randomUUID().toString();
        String wsId = "ws-dis-" + UUID.randomUUID().toString().substring(0, 8);
        registrations.registerExternalStorage(tenant, "idem-dis-" + wsId,
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + wsId, 1L),
                        new StorageAlias(wsId, "/personal/" + wsId,
                                "/personal/" + wsId, "session", "alice", Boolean.TRUE)));
        materializations.materialize(tenant, wsId, "Disabled Check", "alice",
                "idem-dis-mat-" + wsId, List.of());
        String sessionId = insertExternalSession(
                tenant, wsId, "alice", WorkspaceToolProfiles.EXTERNAL_SHELL);

        // Build a resolver with local-process primary and companion DISABLED:
        // must fail closed with 409 workspace_unavailable rather than falling back to local mount.
        ManagedAgentProperties disabled = new ManagedAgentProperties();
        disabled.getRuntimeBroker().setEnabled(true);
        disabled.getRuntimeBroker().setProvisioner(RuntimeProviderKinds.LOCAL_PROCESS);
        disabled.getRuntimeBroker().setExternalWorkspaceCompanionEnabled(false);
        disabled.getHarness().setCapabilityDigest(
                "sha256:1111111111111111111111111111111111111111111111111111111111111111");

        // The Spring-wired resolver (companion=true) resolves the external workspace cleanly.
        var resolved = resolver.resolve(sessionId, null);
        assertThat(resolved.scope().getWorkspaceId()).isEqualTo(wsId);
        assertThat(resolved.scope().getCapabilityDigest())
                .isEqualTo(WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST);

        // Disabled resolver must refuse the same external session with 409.
        SessionQueryStore queryStore = mock(SessionQueryStore.class);
        when(queryStore.findSessionById(sessionId)).thenReturn(java.util.Optional.of(new SessionRecord(
                tenant, sessionId, "qwen-code", "1", null, "ACTIVE", null, null,
                0L, 0L, 0L, 0L, 0L, null, 0L, resolved.binding(),
                "default", WorkspaceToolProfiles.EXTERNAL_SHELL, null, 0, null)));
        WorkspaceExecutionStore executionStore = mock(WorkspaceExecutionStore.class);
        when(executionStore.isExternal(any())).thenReturn(true);
        WorkspaceRuntimeResolver disabledResolver = new WorkspaceRuntimeResolver(
                queryStore, executionStore, disabled, null, registrations);
        assertThatThrownBy(() -> disabledResolver.resolve(sessionId, null))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(ex -> assertThat(((RuntimeBrokerException) ex).getStatusCode()).isEqualTo(409));
    }

    private String insertExternalSession(String tenant, String wsId, String owner, String toolProfile) {
        String sessionId = "sess-" + UUID.randomUUID().toString().substring(0, 12);
        String contextConfigRef = "sha256:" + DigestUtils.sha256Hex(
                (WorkspaceExecutionProfile.CONFIG_REF + "\u0000" + WorkspaceExecutionProfile.POLICY_REF)
                        .getBytes(StandardCharsets.UTF_8));
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, tool_profile, approval_mode,"
                        + " creator_actor_key, owner_actor_key, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1, ?, ?, ?,"
                        + " 'default', ?, ?, 1000, 1000)",
                tenant, sessionId, wsId, wsId, contextConfigRef,
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF,
                toolProfile, owner, owner);
        jdbc.update(
                "INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, replay_floor_sequence, covered_sequence,"
                        + " projection_version, projection_due_at, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, 0, 1, 0, 1000)",
                tenant, sessionId);
        return sessionId;
    }

    private RuntimeBindingRecord insertReadyExternalBinding(String tenant, String sessionId, String wsId) {
        RuntimeScope scope = new RuntimeScope(
                tenant, wsId, "1", "/personal/" + wsId,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, sessionId, RuntimeProviderKinds.EXTERNAL_WORKSPACE, wsId);
        RuntimeBindingRecord created = bindingRepository.findOrCreate(request);
        RuntimeBindingRecord claimed = bindingRepository.claimOperation(
                created.getBindingId(), "test-owner", java.time.Duration.ofSeconds(30));
        assertThat(claimed).isNotNull();
        RuntimeProvisionSeed seed = claimed.getProvisionSeed();
        RuntimeResourceHandle handle = new RuntimeResourceHandle(
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, 1, Map.of("handleId", "ext-handle-" + wsId));
        RuntimeLease lease = new RuntimeLease(
                seed.getProvisionalRuntimeId(),
                java.net.URI.create("http://127.0.0.1:19443"),
                seed.getToken(),
                seed.getLeaseId(),
                seed.getEpoch());
        Instant now = Instant.now();
        RuntimeBindingRecord ready = bindingRepository.compareAndSet(
                claimed, claimed.withAttestation(lease, handle, now, now));
        assertThat(ready).isNotNull();
        bindingRepository.releaseOperation(ready.getBindingId(), "test-owner", ready.getOperationGeneration());
        return ready;
    }

    private static Principal actor(String tenant, String actorId) {
        return new AuthenticatedTenantActor() {
            @Override
            public String getName() {
                return actorId;
            }

            @Override
            public String tenantId() {
                return tenant;
            }

            @Override
            public String actorId() {
                return actorId;
            }
        };
    }
}
