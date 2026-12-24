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
import com.alibaba.qwen.code.managedagent.persistence.JdbcExternalOwnerRecoveryRepository;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.ExternalOwnerRecoveryRepository;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRequestKeys;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeOwnerLossDeclaration;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalOwnerLossDeclarer;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeBackendSelection;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterAll;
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
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.Principal;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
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
            "qwen.managed-agent.runtime-broker.node-executable=/bin/sh",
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
    private static final Path TEST_ROOT = createCanonicalTempRoot();

    private static Path createCanonicalTempRoot() {
        try {
            Path root = Files.createTempDirectory("ext-companion-s1-").toRealPath();
            Path stateDir = Files.createDirectories(root.resolve("broker-state"));
            try {
                Files.setPosixFilePermissions(stateDir, PosixFilePermissions.fromString("rwx------"));
            } catch (UnsupportedOperationException ignored) {
                // Non-POSIX filesystems skip mode bits.
            }
            Files.createDirectories(root.resolve("workspace"));
            Files.writeString(root.resolve("worker.js"), "", StandardCharsets.UTF_8);
            return root;
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    @DynamicPropertySource
    static void registerCanonicalBrokerPaths(DynamicPropertyRegistry registry) {
        registry.add("qwen.managed-agent.runtime-broker.state-directory",
                () -> TEST_ROOT.resolve("broker-state").toString());
        registry.add("qwen.managed-agent.runtime-broker.workspace-cwd",
                () -> TEST_ROOT.resolve("workspace").toString());
        registry.add("qwen.managed-agent.runtime-broker.worker-entry",
                () -> TEST_ROOT.resolve("worker.js").toString());
    }

    @AfterAll
    static void cleanupCanonicalTempRoot() throws IOException {
        try (var walk = Files.walk(TEST_ROOT)) {
            walk.sorted(Comparator.reverseOrder()).forEach(path -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException ignored) {
                    // Best-effort cleanup of temp directory.
                }
            });
        }
    }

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
    @Autowired private JdbcExternalOwnerRecoveryRepository ownerRecoveryRepository;
    @Autowired private ExternalOwnerLossDeclarer ownerLossDeclarer;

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

        // Create a READY external-workspace binding and verify recovery already advertises
        // confirmReattach=true for the private owner while the binding is still READY.
        RuntimeBindingRecord ready = insertReadyExternalBinding(tenant, sessionId, wsId);
        mvc.perform(get("/v1/agents/sessions/{id}/recovery", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "alice")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.actions.confirmReattach").value(true));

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
    void privateExternalWorkspaceListPaginationDoesNotTruncateVisiblePages() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String hiddenId = "ws-a-priv-" + UUID.randomUUID().toString().substring(0, 8);
        String visibleFirst = "ws-b-vis-" + UUID.randomUUID().toString().substring(0, 8);
        String visibleSecond = "ws-c-vis-" + UUID.randomUUID().toString().substring(0, 8);

        registrations.registerExternalStorage(tenant, "idem-pg-h",
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + hiddenId, 1L),
                        new StorageAlias(hiddenId, "/personal/" + hiddenId,
                                "/personal/" + hiddenId, "session", "alice", Boolean.TRUE)));
        materializations.materialize(tenant, hiddenId, "Hidden Private", "alice", "idem-pg-hm", List.of());
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OWNER')",
                tenant, hiddenId, "bob");

        for (String visId : List.of(visibleFirst, visibleSecond)) {
            registrations.registerExternalStorage(tenant, "idem-pg-" + visId,
                    new ExternalStorageRegistration(
                            new ExternalStorageIdentity("worker-gateway", "pk-" + visId, 1L),
                            new StorageAlias(visId, "/enterprise/" + visId,
                                    "/enterprise/" + visId, "session")));
            materializations.materialize(tenant, visId, "Visible " + visId, "bob",
                    "idem-pg-mat-" + visId, List.of());
        }

        String page1Body = mvc.perform(get("/v1/agents/workspaces")
                        .param("limit", "1")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "bob")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(1))
                .andExpect(jsonPath("$.data[0].id").value(visibleFirst))
                .andExpect(jsonPath("$.has_more").value(true))
                .andReturn().getResponse().getContentAsString();
        String cursor = JSON.readTree(page1Body).path("next_cursor").asText();
        assertThat(cursor).isNotBlank();

        mvc.perform(get("/v1/agents/workspaces")
                        .param("limit", "1")
                        .param("cursor", cursor)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "bob")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(1))
                .andExpect(jsonPath("$.data[0].id").value(visibleSecond))
                .andExpect(jsonPath("$.has_more").value(false));
    }

    @Test
    void delayedSameKeyRetryDoesNotRetireSubsequentReadyBinding() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String wsId = "ws-idem-" + UUID.randomUUID().toString().substring(0, 8);
        registrations.registerExternalStorage(tenant, "idem-race-" + wsId,
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + wsId, 1L),
                        new StorageAlias(wsId, "/personal/" + wsId,
                                "/personal/" + wsId, "session", "alice", Boolean.TRUE)));
        materializations.materialize(tenant, wsId, "Idempotency Race", "alice",
                "idem-race-mat-" + wsId, List.of());
        String sessionId = insertExternalSession(
                tenant, wsId, "alice", WorkspaceToolProfiles.EXTERNAL_SHELL);

        RuntimeBindingRecord oldBinding = insertReadyExternalBinding(tenant, sessionId, wsId);
        List<ExternalOwnerLossDeclarer.BindingTarget> oldTargets = ownerLossDeclarer.findTargets(
                tenant, sessionId, wsId, wsId);
        assertThat(oldTargets).containsExactly(
                new ExternalOwnerLossDeclarer.BindingTarget(oldBinding.getBindingId(), oldBinding.getGeneration()));

        // Request A claims the idempotency key and freezes oldTargets, then stalls until its claim expires.
        String digest = "sha256:" + DigestUtils.sha256Hex("race-digest-" + sessionId);
        ExternalOwnerRecoveryRepository.Claim claimA = ownerRecoveryRepository.claimOrLoad(
                tenant, sessionId, wsId, wsId, "alice", "shared-race-key", digest, "reboot",
                () -> oldTargets);
        assertThat(claimA.isCompleted()).isFalse();
        jdbc.update("UPDATE ma_operation SET claim_until = 0 WHERE operation_id = ?", claimA.operationId());

        // Request B with the same Idempotency-Key takes over, retires oldBinding, and completes.
        // It must reuse the frozen targets without scanning current bindings.
        ExternalOwnerRecoveryRepository.Claim claimB = ownerRecoveryRepository.claimOrLoad(
                tenant, sessionId, wsId, wsId, "alice", "shared-race-key", digest, "reboot",
                () -> {
                    throw new AssertionError("existing claim must not rescan active bindings");
                });
        assertThat(claimB.isCompleted()).isFalse();
        assertThat(claimB.operationId()).isEqualTo(claimA.operationId());
        List<ExternalOwnerLossDeclarer.ClearedBinding> clearedB = ownerLossDeclarer.declareOwnerConfirmedLoss(
                tenant, sessionId, wsId, wsId, claimB.operationId(), claimB.targets());
        assertThat(clearedB).extracting(ExternalOwnerLossDeclarer.ClearedBinding::bindingId)
                .containsExactly(oldBinding.getBindingId());
        var resultB = ownerRecoveryRepository.complete(
                tenant, sessionId, wsId, wsId, "alice", claimB.operationId(), "shared-race-key", digest,
                claimB.claimOwner(), claimB.claimGeneration(), "reboot", claimB.targets(),
                List.of(oldBinding.getBindingId()),
                clearedB.stream().map(ExternalOwnerLossDeclarer.ClearedBinding::evidenceId).toList(),
                "reattached");
        assertThat(resultB.replayed()).isFalse();
        assertThat(bindingRepository.findById(oldBinding.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);

        // A fresh replacement READY binding is created on the same session before stalled request A resumes.
        RuntimeBindingRecord freshReady = insertReadyExternalBinding(tenant, sessionId, wsId);
        assertThat(freshReady.getBindingId()).isNotEqualTo(oldBinding.getBindingId());

        // Stalled request A resumes with its frozen targets and tries to complete:
        // must NOT touch freshReady and must replay B's result cleanly.
        ownerLossDeclarer.declareOwnerConfirmedLoss(
                tenant, sessionId, wsId, wsId, claimA.operationId(), claimA.targets());
        var resultA = ownerRecoveryRepository.complete(
                tenant, sessionId, wsId, wsId, "alice", claimA.operationId(), "shared-race-key", digest,
                claimA.claimOwner(), claimA.claimGeneration(), "reboot", claimA.targets(),
                List.of(), List.of(), "already_clear");
        assertThat(resultA.replayed()).isTrue();
        assertThat(resultA.operationId()).isEqualTo(resultB.operationId());
        assertThat(resultA.clearedBindingIds()).containsExactly(oldBinding.getBindingId());
        assertThat(bindingRepository.findById(freshReady.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.READY);

        // A late HTTP retry reusing the same Idempotency-Key also replays without touching freshReady.
        String replayKey = "http-race-key-1";
        RuntimeBindingRecord secondOld = freshReady;
        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", replayKey)
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"second reboot\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.clearedBindingIds[0]").value(secondOld.getBindingId()));
        RuntimeBindingRecord thirdReady = insertReadyExternalBinding(tenant, sessionId, wsId);
        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", replayKey)
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"second reboot\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("X-Qwen-Idempotent-Replay", "true"))
                .andExpect(jsonPath("$.clearedBindingIds[0]").value(secondOld.getBindingId()));
        assertThat(bindingRepository.findById(thirdReady.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.READY);
    }

    @Test
    void completedIdempotentReplayIsNotBlockedByActiveBindingScanCap() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String wsId = "ws-overlimit-" + UUID.randomUUID().toString().substring(0, 8);
        String mountRoot = "/personal/" + wsId;
        registrations.registerExternalStorage(tenant, "idem-overlimit-" + wsId,
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + wsId, 1L),
                        new StorageAlias(wsId, mountRoot, mountRoot, "session", "alice", Boolean.TRUE)));
        materializations.materialize(tenant, wsId, "Overlimit Replay", "alice",
                "idem-overlimit-mat-" + wsId, List.of());
        String sessionId = insertExternalSession(tenant, wsId, "alice", WorkspaceToolProfiles.EXTERNAL_SHELL);

        // Operation K completes while the scan is cheap.
        String completedBody = mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "overlimit-key-1")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"initial confirm\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("already_clear"))
                .andReturn().getResponse().getContentAsString();
        String operationId = JSON.readTree(completedBody).path("operationId").asText();
        assertThat(operationId).isNotBlank();

        // Now seed 2,100 non-terminal bindings on the same tenant/storage (other sessions),
        // exceeding the 20x100 page cap so a fresh active-binding scan cannot prove completion.
        List<Object[]> active = new ArrayList<>();
        for (int i = 0; i < 2100; i++) {
            String isolationKey = "other-session-" + i;
            String cwd = mountRoot + "/active-" + i;
            RuntimeScope scope = new RuntimeScope(tenant, wsId, "1", cwd,
                    ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
            RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                    scope, isolationKey, RuntimeProviderKinds.EXTERNAL_WORKSPACE, wsId);
            active.add(new Object[]{wsId + "-act-" + i,
                    RuntimeRequestKeys.requestKey(request),
                    RuntimeRequestKeys.scopeKey(scope),
                    tenant, wsId, cwd, isolationKey, wsId});
        }
        jdbc.batchUpdate(
                "INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id,"
                        + " workspace_id, workspace_generation, canonical_cwd, capability_digest,"
                        + " isolation_class, isolation_key, provisioner_kind, storage_id,"
                        + " runtime_generation, binding_state, attestation_generation,"
                        + " is_drain_requested, operation_generation, record_version, last_active_at)"
                        + " VALUES (?, ?, ?, ?, ?, '1', ?, '"
                        + ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST + "',"
                        + " 'session', ?, '" + RuntimeProviderKinds.EXTERNAL_WORKSPACE + "', ?, 1,"
                        + " 'PROVISIONING', 0, FALSE, 0, 0, 1000)",
                active);

        // Confirm the scan cap is genuinely active: a fresh key fails closed with retryable 503.
        assertThatThrownBy(() -> ownerLossDeclarer.findTargets(tenant, sessionId, wsId, wsId))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(ex -> {
                    RuntimeBrokerException rbe = (RuntimeBrokerException) ex;
                    assertThat(rbe.getStatusCode()).isEqualTo(503);
                    assertThat(rbe.getCode()).isEqualTo("runtime_broker_busy");
                });
        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "fresh-overlimit-key")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"new key must fail closed\"}"))
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error.code").value("runtime_broker_busy"));

        // Replaying the completed key must return the original operationId without scanning.
        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "overlimit-key-1")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"initial confirm\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("X-Qwen-Idempotent-Replay", "true"))
                .andExpect(jsonPath("$.operationId").value(operationId))
                .andExpect(jsonPath("$.replayed").value(true))
                .andExpect(jsonPath("$.state").value("already_clear"));

        // Reusing the completed key with a different reason must be 409 idempotency_conflict,
        // not blocked behind the scan cap as 503.
        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "overlimit-key-1")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"different reason\"}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("idempotency_conflict"));
    }

    @Test
    void incompleteEvidenceRefusesWithoutMarkingLostAndStalledDrainFailsClosed() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String wsId = "ws-nohandle-" + UUID.randomUUID().toString().substring(0, 8);
        registrations.registerExternalStorage(tenant, "idem-nh-" + wsId,
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + wsId, 1L),
                        new StorageAlias(wsId, "/personal/" + wsId,
                                "/personal/" + wsId, "session", "alice", Boolean.TRUE)));
        materializations.materialize(tenant, wsId, "No Handle", "alice",
                "idem-nh-mat-" + wsId, List.of());
        String sessionId = insertExternalSession(
                tenant, wsId, "alice", WorkspaceToolProfiles.EXTERNAL_SHELL);

        // Simulate a pre-handle provision failure that landed in RECOVERY_BLOCKED with null resourceHandle.
        RuntimeScope scope = new RuntimeScope(
                tenant, wsId, "1", "/personal/" + wsId,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        RuntimeBindingRecord created = bindingRepository.findOrCreate(new RuntimeProvisionRequest(
                scope, sessionId, RuntimeProviderKinds.EXTERNAL_WORKSPACE, wsId));
        RuntimeBindingRecord claimed = bindingRepository.claimOperation(
                created.getBindingId(), "test-owner", Duration.ofSeconds(30));
        RuntimeBindingRecord blocked = bindingRepository.compareAndSet(claimed, claimed.withState(
                RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, Instant.now()));
        assertThat(blocked).isNotNull();
        assertThat(blocked.getResourceHandle()).isNull();
        bindingRepository.releaseOperation(blocked.getBindingId(), "test-owner", blocked.getOperationGeneration());

        // Without a durable handle/evidence, recovery query must NOT advertise confirmReattach.
        mvc.perform(get("/v1/agents/sessions/{id}/recovery", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "alice")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.actions.confirmReattach").doesNotExist());

        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "nh-key-1")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"provision failed\"}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("external_owner_recovery_incomplete_evidence"));

        // Binding must stay RECOVERY_BLOCKED (never LOST) and no COMPLETED operation may be stored.
        RuntimeBindingRecord afterRefusal = bindingRepository.findById(blocked.getBindingId());
        assertThat(afterRefusal.getState()).isEqualTo(RuntimeBindingRecord.State.RECOVERY_BLOCKED);
        assertThat(afterRefusal.getLossEvidence()).isNull();
        Integer completedRows = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_operation WHERE session_id = ? AND state = 'COMPLETED'",
                Integer.class, sessionId);
        assertThat(completedRows).isZero();

        // Stalled finishLostRecovery (stays LOST after all 16 passes) must fail with 503 and
        // must not evict local placement cache or report success.
        String stalledWsId = wsId + "-stalled";
        RuntimeBindingRepository stalledRepo = mock(RuntimeBindingRepository.class);
        RuntimeSessionRepository sessionRepo = mock(RuntimeSessionRepository.class);
        ToolExecutionRepository execRepo = mock(ToolExecutionRepository.class);
        RuntimeProvisioner mockProvisioner = mock(RuntimeProvisioner.class);
        RuntimeBindingRecord readyRecord = insertReadyExternalBinding(tenant, sessionId + "-stalled", stalledWsId);
        RuntimeBindingRecord fakeClaimed = readyRecord;
        RuntimeBindingRecord fakeBlocked = readyRecord.withState(
                RuntimeBindingRecord.State.RECOVERY_BLOCKED, readyRecord.getLease(), Instant.now());
        when(stalledRepo.claimOperation(anyString(), anyString(), any())).thenReturn(fakeClaimed);
        when(stalledRepo.compareAndSet(any(), any())).thenAnswer(inv -> inv.getArgument(1));
        when(stalledRepo.renewOperation(anyString(), anyString(), anyLong(), any()))
                .thenAnswer(inv -> fakeBlocked.withState(
                        RuntimeBindingRecord.State.LOST, readyRecord.getLease(), Instant.now()));
        when(stalledRepo.finishLostRecovery(any(), any(), any()))
                .thenAnswer(inv -> inv.getArgument(2));
        when(execRepo.hasActiveNonTerminalByBinding(anyString(), anyLong())).thenReturn(false);

        RuntimeOwnerLossDeclaration stalledDeclarer = new RuntimeOwnerLossDeclaration(
                stalledRepo, sessionRepo, execRepo, mockProvisioner, lost -> {},
                "broker-stalled", Duration.ofSeconds(30), Clock.systemUTC());
        assertThatThrownBy(() -> stalledDeclarer.declareOwnerConfirmedLoss(
                tenant, sessionId + "-stalled", stalledWsId, stalledWsId, "op-stalled-1",
                List.of(new ExternalOwnerLossDeclarer.BindingTarget(
                        readyRecord.getBindingId(), readyRecord.getGeneration()))))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(ex -> {
                    RuntimeBrokerException rbe = (RuntimeBrokerException) ex;
                    assertThat(rbe.getStatusCode()).isEqualTo(503);
                    assertThat(rbe.getCode()).isEqualTo("runtime_broker_busy");
                });
        verify(mockProvisioner, never()).forgetPlacement(any());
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

    @Test
    void ownerRecoveryScanFindsWorkspaceScopedReadyBindingBeyondReleasedHistory() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String wsId = "ws-scan-" + UUID.randomUUID().toString().substring(0, 8);
        String mountRoot = "/shared/" + wsId;
        registrations.registerExternalStorage(tenant, "idem-scan-" + wsId,
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + wsId, 1L),
                        new StorageAlias(wsId, mountRoot, mountRoot, "workspace", "alice", Boolean.TRUE)));
        materializations.materialize(tenant, wsId, "Scan History", "alice",
                "idem-scan-mat-" + wsId, List.of());
        String sessionId = insertExternalSession(tenant, wsId, "alice", WorkspaceToolProfiles.SHELL);
        RuntimeBindingRecord ready = insertReadySharedExternalBinding(tenant, wsId, mountRoot,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
        assertThat(ready.getBindingId()).isGreaterThan("0-1999");

        // Seed 2,000 terminal (RELEASED) generations that sort before the READY
        // generation: the old storage scan stopped after 20 pages and reported
        // "already_clear" while the READY binding still held the slot.
        List<Object[]> released = new ArrayList<>();
        for (int i = 0; i < 2000; i++) {
            String id = String.format("0-%04d", i);
            String historyCwd = mountRoot + "/history-" + i;
            RuntimeScope historyScope = new RuntimeScope(tenant, wsId, "1", historyCwd,
                    ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
            RuntimeProvisionRequest historyRequest = new RuntimeProvisionRequest(
                    historyScope, null, RuntimeProviderKinds.EXTERNAL_WORKSPACE, wsId);
            released.add(new Object[]{id,
                    RuntimeRequestKeys.requestKey(historyRequest),
                    RuntimeRequestKeys.scopeKey(historyScope),
                    tenant, wsId, historyCwd, wsId});
        }
        jdbc.batchUpdate(
                "INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id,"
                        + " workspace_id, workspace_generation, canonical_cwd, capability_digest,"
                        + " isolation_class, provisioner_kind, storage_id, runtime_generation,"
                        + " binding_state, attestation_generation, is_drain_requested,"
                        + " operation_generation, record_version, last_active_at)"
                        + " VALUES (?, ?, ?, ?, ?, '1', ?, '"
                        + ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST + "',"
                        + " 'workspace', '" + RuntimeProviderKinds.EXTERNAL_WORKSPACE + "', ?, 1,"
                        + " 'RELEASED', 0, FALSE, 0, 0, 1000)",
                released);

        assertThat(ownerLossDeclarer.findTargets(tenant, sessionId, wsId, wsId))
                .containsExactly(new ExternalOwnerLossDeclarer.BindingTarget(
                        ready.getBindingId(), ready.getGeneration()));
        assertThat(ownerLossDeclarer.hasRecoverableExternalBinding(tenant, sessionId, wsId, wsId)).isTrue();

        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "scan-key-1")
                        .principal(actor(tenant, "alice"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"device reset\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("reattached"))
                .andExpect(jsonPath("$.clearedBindingIds[0]").value(ready.getBindingId()));
        assertThat(bindingRepository.findById(ready.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
    }

    @Test
    void ownerRecoveryScanFailsRetryablyWhenActiveEnumerationExceedsItsPageCap() {
        RuntimeBindingRepository stub = mock(RuntimeBindingRepository.class);
        List<RuntimeBindingRecord> fullPage = new ArrayList<>();
        for (int i = 0; i < 100; i++) {
            RuntimeBindingRecord row = mock(RuntimeBindingRecord.class);
            when(row.getBindingId()).thenReturn(String.format("cap-%04d", i));
            when(row.getRequest()).thenReturn(null);
            fullPage.add(row);
        }
        when(stub.findActiveByStorage(anyString(), anyString(), any(), anyInt()))
                .thenReturn(fullPage);
        RuntimeOwnerLossDeclaration declarer = new RuntimeOwnerLossDeclaration(stub,
                mock(RuntimeSessionRepository.class), mock(ToolExecutionRepository.class),
                mock(RuntimeProvisioner.class), lost -> {},
                "broker-cap", Duration.ofSeconds(30), Clock.systemUTC());

        assertThatThrownBy(() -> declarer.findTargets("tenant", "session", "ws", "ws"))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(ex -> {
                    RuntimeBrokerException rbe = (RuntimeBrokerException) ex;
                    assertThat(rbe.getStatusCode()).isEqualTo(503);
                    assertThat(rbe.getCode()).isEqualTo("runtime_broker_busy");
                    assertThat(rbe.isRetryable()).isTrue();
                });
        // The capability hint is fail-safe: unknown is advertised, never hidden.
        assertThat(declarer.hasRecoverableExternalBinding("tenant", "session", "ws", "ws")).isTrue();
        verify(stub, never()).findByStorage(anyString(), anyString(), any(), anyInt());
        verify(stub, never()).findByHarnessSession(anyString(), anyString(), any(), anyInt());
    }

    @Test
    void sharedWorkspaceDeveloperBindingAdvertisesTerminalHintWhileFilesOnlyStaysFalse() {
        String tenant = UUID.randomUUID().toString();
        String devWs = "ws-shared-dev-" + UUID.randomUUID().toString().substring(0, 8);
        String devMount = "/shared/" + devWs;
        registrations.registerExternalStorage(tenant, "idem-shared-" + devWs,
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + devWs, 1L),
                        new StorageAlias(devWs, devMount, devMount, "workspace")));
        materializations.materialize(tenant, devWs, "Shared Developer", "alice",
                "idem-shared-mat-" + devWs, List.of());
        insertReadySharedExternalBinding(tenant, devWs, devMount,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
        ContextBinding devBinding = new ContextBinding(tenant, devWs, 1, devWs, ".",
                WorkspaceExecutionProfile.CONFIG_REF, 1);
        SessionRecord devSession = new SessionRecord(tenant, "sess-dev-" + devWs, "qwen-code", "1",
                "Shared Developer", "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                devBinding, "default", WorkspaceToolProfiles.SHELL, null, 1);
        assertThat(resolver.isExternalBinding(devBinding)).isTrue();
        var devHints = resolver.externalTerminalHints(devSession);
        assertThat(devHints.terminal()).isTrue();
        assertThat(devHints.userShell()).isTrue();

        String filesWs = "ws-shared-files-" + UUID.randomUUID().toString().substring(0, 8);
        String filesMount = "/shared/" + filesWs;
        registrations.registerExternalStorage(tenant, "idem-shared-" + filesWs,
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + filesWs, 1L),
                        new StorageAlias(filesWs, filesMount, filesMount, "workspace")));
        materializations.materialize(tenant, filesWs, "Shared Files", "alice",
                "idem-shared-mat-" + filesWs, List.of());
        insertReadySharedExternalBinding(tenant, filesWs, filesMount,
                WorkspaceExecutionProfile.CAPABILITY_DIGEST);
        ContextBinding filesBinding = new ContextBinding(tenant, filesWs, 1, filesWs, ".",
                WorkspaceExecutionProfile.CONFIG_REF, 1);
        SessionRecord filesSession = new SessionRecord(tenant, "sess-files-" + filesWs, "qwen-code", "1",
                "Shared Files", "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                filesBinding, "default", WorkspaceToolProfiles.EXTERNAL_FILES, null, 1);
        var filesHints = resolver.externalTerminalHints(filesSession);
        assertThat(filesHints.terminal()).isFalse();
        assertThat(filesHints.userShell()).isFalse();
        SessionRecord developerOnFiles = new SessionRecord(tenant, "sess-dev-files-" + filesWs, "qwen-code", "1",
                "Dev on Files", "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                filesBinding, "default", WorkspaceToolProfiles.SHELL, null, 1);
        var developerOnFilesHints = resolver.externalTerminalHints(developerOnFiles);
        assertThat(developerOnFilesHints.terminal()).isFalse();
        assertThat(developerOnFilesHints.userShell()).isFalse();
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
        return attestReadyBinding(request, wsId);
    }

    private RuntimeBindingRecord insertReadySharedExternalBinding(String tenant, String wsId,
            String mountRoot, String capabilityDigest) {
        RuntimeScope scope = new RuntimeScope(
                tenant, wsId, "1", mountRoot, capabilityDigest, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, null, RuntimeProviderKinds.EXTERNAL_WORKSPACE, wsId);
        return attestReadyBinding(request, wsId);
    }

    private RuntimeBindingRecord attestReadyBinding(RuntimeProvisionRequest request, String wsId) {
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
