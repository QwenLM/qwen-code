package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationKind;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowable;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:workspace-admission;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
@AutoConfigureMockMvc
class ManagedWorkspaceAdmissionTest {
    @Autowired
    private MockMvc mvc;

    @Autowired
    private ObjectMapper mapper;

    @Autowired
    private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;

    @Autowired
    private ManagedAgentStore store;

    @Autowired
    private ManagedSessionStore sessionStore;

    @Autowired
    private ManagedAgentService service;

    @Autowired
    private JdbcManagedWorkspaceRegistry registry;

    @Autowired
    private JdbcSessionWorktreeStore worktreeStore;

    @Autowired
    private ManagedAgentProperties contextProperties;

    @Autowired
    @Qualifier("managedAgentTransactionManager")
    private PlatformTransactionManager transactionManager;

    @Test
    void publicChildrenKeepLaunchPolicyAndModelAfterParentChangesAndDeploymentDisable() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-public-child", "storage-public-child", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-public-child", "actor-a", true);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        assertThat(properties.getHarness().isWorkspaceChildAgentsEnabled()).isTrue();
        properties.getHarness().setApprovalMode("default");
        var enabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var tx = new TransactionTemplate(transactionManager);
        var selection = new WorkspaceSelection("ws-public-child", ".");
        var old = tx.execute(status -> enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("old")
                .requestDigest("old-digest")
                .agentId("qwen-code")
                .selection(selection)
                .build()));
        assertThat(enabled.requireSession(tenant, old.sessionId()).publicChildAgentsVersion()).isZero();
        var parent = tx.execute(status -> enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("public")
                .requestDigest("public-digest")
                .agentId("qwen-code")
                .selection(selection)
                .approvalSelectionSupported(true)
                .planModeSupported(true)
                .publicChildrenSupported(true)
                .build()));
        assertThat(enabled.requireSession(tenant, parent.sessionId()).publicChildAgentsVersion()).isEqualTo(1);
        var snapshot = mapper.readTree("""
                {"version":1,"sourcePromptId":"source-1","approvalMode":"auto-edit","approvalRevision":2,
                 "modelId":"launch-model","modelRevision":4,"skillsRef":null,
                 "modelRoute":{"authType":"openai","endpointDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                 "providerPin":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                 "origin":{"modelId":"source-model","authType":"openai","endpointDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                 "providerPin":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}}}
                """);
        jdbc.update("UPDATE ma_session SET selected_approval_mode = 'auto', approval_revision = 3 WHERE tenant_id = ? AND session_id = ?",
                tenant, parent.sessionId());
        properties.getHarness().setWorkspaceChildAgentsEnabled(false);
        var disabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var lineage = new com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage(parent.sessionId(), parent.sessionId(), "run-public", 1);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "write a file"));
        var autoSnapshot = ((com.fasterxml.jackson.databind.node.ObjectNode) snapshot.deepCopy()).put("approvalMode", "auto");
        assertThatThrownBy(() -> tx.execute(status -> disabled.insertPublicChildSessionCommand(tenant, parent.sessionId(), "auto-launch", "auto-digest",
                "child", input, "payload", lineage, autoSnapshot))).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("child_launch_snapshot_invalid"));
        var child = tx.execute(status -> disabled.insertPublicChildSessionCommand(tenant, parent.sessionId(), "launch", "launch-digest",
                "child", input, "payload", lineage, snapshot));
        assertThat(disabled.requireSession(tenant, child.sessionId()).publicChildAgentsVersion()).isEqualTo(1);
        assertThat(disabled.requireSession(tenant, child.sessionId()).approvalMode()).isEqualTo("auto-edit");
        var model = disabled.findTurnModelSelection(tenant, child.sessionId(), disabled.findTurn(tenant, child.sessionId(), child.turnId()).orElseThrow().promptId());
        assertThat(model.modelId()).isEqualTo("launch-model");
        assertThat(model.revision()).isEqualTo(1);
        assertThat(tx.execute(status -> disabled.insertPublicChildSessionCommand(tenant, parent.sessionId(), "launch", "launch-digest",
                "child", input, "payload", lineage, snapshot)).sessionId()).isEqualTo(child.sessionId());
        assertThatThrownBy(() -> tx.execute(status -> disabled.insertTurnCommand(tenant, "actor-a", "new-child-turn", "digest",
                child.sessionId(), input, "payload"))).isInstanceOf(ManagedAgentException.class);
        var fresh = tx.execute(status -> disabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("disabled")
                .requestDigest("disabled-digest")
                .agentId("qwen-code")
                .selection(selection)
                .approvalSelectionSupported(true)
                .planModeSupported(true)
                .publicChildrenSupported(true)
                .build()));
        assertThat(disabled.requireSession(tenant, fresh.sessionId()).publicChildAgentsVersion()).isZero();
    }

    @Test
    void sshRootAdmitsBuiltinPublicChildrenWithoutExtensionExecution() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-ssh-child", "storage-ssh-child", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-ssh-child", "actor-a", true);
        // An open (unfenced) SSH storage registration naming the granted node.
        jdbc.update("INSERT INTO ma_storage"
                        + " (tenant_id,storage_id,storage_kind,registration_json,fence_operation_id)"
                        + " VALUES (?,?,?,?,NULL)",
                tenant, "storage-ssh-child", "SSH_LOCAL", "{\"nodeId\":\"remote\"}");
        var node = new com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings.Node(
                "remote", "Remote", "remote-host", "/node", "/cli.js", "/state",
                List.of("/work"), 41270, "0.25.1",
                List.of(new com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings.Access(
                        tenant, "actor-a")));
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        // D5′: the SSH arm of admitsPublicChildAgents — provisioner, a
        // configured node and session isolation; extension execution stays off.
        properties.getRuntimeBroker().setProvisioner("ssh-process");
        properties.getRuntimeBroker().getSsh().setEnabled(true);
        properties.getRuntimeBroker().getSsh().setNodes(List.of(node));
        assertThat(properties.admitsPublicChildAgents()).isTrue();
        // The autowired registry reads the context's SSH settings live; grant
        // the node access there for this test and restore afterwards.
        var contextSsh = contextProperties.getRuntimeBroker().getSsh();
        contextSsh.setEnabled(true);
        contextSsh.setNodes(List.of(node));
        try {
            var sshStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                    Clock.systemUTC(), ignored -> {}, registry, properties,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            var tx = new TransactionTemplate(transactionManager);
            var selection = new WorkspaceSelection("ws-ssh-child", ".");
            var parent = tx.execute(status -> sshStore.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor-a")
                    .idempotencyKey("ssh-public")
                    .requestDigest("ssh-public-digest")
                    .agentId("qwen-code")
                    .selection(selection)
                    .approvalSelectionSupported(true)
                    .planModeSupported(true)
                    .publicChildrenSupported(true)
                    .build()));
            assertThat(sshStore.requireSession(tenant, parent.sessionId()).publicChildAgentsVersion()).isEqualTo(1);
            var lineage = new com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage(
                    parent.sessionId(), parent.sessionId(), "run-ssh", 1);
            var snapshot = mapper.readTree("""
                    {"version":1,"sourcePromptId":"source-1","approvalMode":"default","approvalRevision":0,
                     "modelId":"launch-model","modelRevision":1,"skillsRef":null,
                     "modelRoute":{"authType":"openai","endpointDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                     "providerPin":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}}
                    """);
            var child = tx.execute(status -> sshStore.insertPublicChildSessionCommand(tenant, parent.sessionId(),
                    "ssh-launch", "ssh-launch-digest", "child",
                    List.<Map<String, Object>>of(Map.of("type", "text", "text", "write a file")),
                    "payload", lineage, snapshot));
            assertThat(sshStore.requireSession(tenant, child.sessionId()).publicChildAgentsVersion()).isEqualTo(1);
            assertThat(sshStore.requireSession(tenant, child.sessionId()).approvalMode()).isEqualTo("default");
        } finally {
            contextSsh.setEnabled(false);
            contextSsh.setNodes(List.of());
        }
    }

    @ParameterizedTest
    @CsvSource({"false, yolo", "false, default", "false, auto-edit", "true, default", "true, auto-edit"})
    void internalTeamLeadPinsPrivatePolicyAndSeparatesPublicReplay(boolean shellEnabled, String mode) {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-lead", "storage-lead", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-lead", "actor-a", true);
        grant(tenant, "ws-lead", "reader", false);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(shellEnabled);
        properties.getHarness().setApprovalMode(mode);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage-lead", "/workspace")));
        var admitted = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var transaction = new TransactionTemplate(transactionManager);
        var selection = new WorkspaceSelection("ws-lead", ".");
        var first = transaction.execute(status -> admitted.insertInternalTeamLeadSessionCommand(
                tenant, "actor-a", "internal", "digest", "lead", selection));
        var session = admitted.requireSession(tenant, first.sessionId());
        assertThat(session.agentId()).isEqualTo("qwen-code");
        assertThat(session.agentRevision()).isEqualTo(properties.getAgentRevision());
        assertThat(session.agentDefinitionDigest()).isNull();
        assertThat(session.approvalMode()).isEqualTo(mode);
        assertThat(session.toolProfile()).isEqualTo(WorkspaceToolProfiles.INTERNAL_TEAM_LEAD);
        assertThat(first.turnId()).isNull();
        assertThat(WorkspaceToolProfiles.isPublicShell(session.toolProfile())).isFalse();
        String actorKey = "actor-a";
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                + " AND creator_actor_key = ? AND owner_actor_key = ?", Integer.class,
                tenant, first.sessionId(), actorKey, actorKey)).isEqualTo(1);
        properties.setAgentRevision("new-deployment");
        properties.getHarness().setApprovalMode("default");
        properties.getHarness().setWorkspaceShellEnabled(!shellEnabled);
        properties.getHarness().setWorkspaceFilesEnabled(false);
        var changed = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var replay = transaction.execute(status -> changed.insertInternalTeamLeadSessionCommand(
                tenant, "actor-a", "internal", "digest", "ignored", selection));
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.sessionId()).isEqualTo(first.sessionId());
        assertThat(changed.requireSession(tenant, first.sessionId())).isEqualTo(session);
        assertRefused(() -> transaction.execute(status -> changed.insertInternalTeamLeadSessionCommand(
                tenant, "actor-a", "fresh-disabled", "digest", null, selection)), "workspace_unavailable");
        assertRefused(() -> transaction.execute(status -> changed.insertInternalTeamLeadSessionCommand(
                tenant, "actor-a", "internal", "different", null, selection)), "idempotency_conflict");
        assertRefused(() -> transaction.execute(status -> admitted.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("internal")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(selection)
                .build())), "idempotency_conflict");
        assertRefused(() -> admitted.replayWorkspaceSessionCommand(tenant, "actor-a", "internal", "digest"),
                "idempotency_conflict");
        var publicSession = transaction.execute(status -> admitted.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("public")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(selection)
                .build()));
        assertThat(admitted.requireSession(tenant, publicSession.sessionId()).toolProfile())
                .isEqualTo(shellEnabled ? WorkspaceToolProfiles.SHELL : WorkspaceToolProfiles.FILES);
        assertRefused(() -> transaction.execute(status -> admitted.insertInternalTeamLeadSessionCommand(
                tenant, "actor-a", "public", "digest", null, selection)), "idempotency_conflict");
        var turn = transaction.execute(status -> admitted.insertTurnCommand(tenant, "SUBMIT_TURN", "lead-turn",
                "turn-digest", first.sessionId(), List.of(Map.of("type", "text", "text", "go")), "turn-digest"));
        assertThat(turn.turnId()).isNotNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?",
                Integer.class, tenant)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ?",
                Integer.class, tenant)).isEqualTo(1);
        var projection = new ManagedAgentService(admitted, new RequestDigests(), mock(HarnessCoordinator.class),
                new UnavailableHarnessConnector(), registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(projection.getPublicSession(tenant, "actor-a", first.sessionId()).capabilities().foregroundShell()).isNull();
        var lineage = new com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage(
                first.sessionId(), first.sessionId(), "member-run", 1);
        var child = transaction.execute(status -> admitted.insertChildSessionCommand(tenant, first.sessionId(),
                "member-create", "member-digest", "member", List.of(), null, lineage));
        var childRow = admitted.requireSession(tenant, child.sessionId());
        assertThat(childRow.toolProfile()).isEqualTo(WorkspaceToolProfiles.INTERNAL_TEAM_LEAD);
        assertThat(childRow.approvalMode()).isEqualTo(mode);
        assertThat(admitted.findChildLineage(tenant, child.sessionId())).isEqualTo(lineage);
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED' WHERE tenant_id = ? AND session_id = ?",
                tenant, first.sessionId());
        var close = transaction.execute(status -> admitted.beginWorkspaceLifecycle(tenant, first.sessionId(),
                com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind.CLOSE,
                "actor-a", "actor-digest", "close-lead", "close-digest", true, 0));
        assertThat(close.operation().lifecycleProtocolVersion()).isZero();
    }

    @ParameterizedTest
    @ValueSource(strings = {"files-off", "reader", "missing-mount", "config", "policy", "registry", "migration"})
    void internalTeamLeadCannotMintWithoutWorkspaceExecutionPrerequisites(String refusal) {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-lead", "storage-lead",
                "config".equals(refusal) ? "other" : WorkspaceExecutionProfile.CONFIG_REF,
                "policy".equals(refusal) ? "other" : WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-lead", "actor-a", !"reader".equals(refusal));
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(!"files-off".equals(refusal));
        if (!"missing-mount".equals(refusal)) {
            properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                    new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage-lead", "/workspace")));
        }
        if ("registry".equals(refusal)) {
            jdbc.update("UPDATE ma_workspace SET state = 'DRAINING' WHERE tenant_id = ?", tenant);
        }
        if ("migration".equals(refusal)) {
            fenceStorage(tenant, "storage-lead");
        }
        var defensive = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThatThrownBy(() -> new TransactionTemplate(transactionManager).execute(status ->
                defensive.insertInternalTeamLeadSessionCommand(tenant, "actor-a", "internal", "digest", null,
                        new WorkspaceSelection("ws-lead", "."))))
                .isInstanceOfAny(ManagedAgentException.class, com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?",
                Integer.class, tenant)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'SESSION_CREATE_ACTOR' AND tenant_id = ?",
                Integer.class, tenant)).isZero();
    }

    @ParameterizedTest
    @CsvSource({"true, yolo", "true, unknown", "true, plan", "true, ''", "false, default", "false, auto-edit"})
    void foregroundShellRequiresFilesAndPersistedAskingApproval(boolean filesEnabled, String mode) {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-shell", "storage-shell", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-shell", "actor-a", true);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        var enabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String session = new TransactionTemplate(transactionManager).execute(status ->
                enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId("actor-a")
                        .idempotencyKey("create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("ws-shell", "."))
                        .build()).sessionId());
        jdbc.update("UPDATE ma_session SET approval_mode = ? WHERE tenant_id = ? AND session_id = ?", mode, tenant, session);
        properties.getHarness().setWorkspaceFilesEnabled(filesEnabled);
        var defensive = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var projection = new ManagedAgentService(defensive, new RequestDigests(), mock(HarnessCoordinator.class),
                new UnavailableHarnessConnector(), registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(projection.getPublicSession(tenant, "actor-a", session).capabilities().foregroundShell()).isFalse();
        assertThat(projection.getWebShellSession(tenant, "actor-a", session).capabilities().foregroundShell()).isFalse();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void sessionReadsOmitForegroundShellForFilesAndUnbound(boolean bound) throws Exception {
        String tenant = UUID.randomUUID().toString();
        if (bound) {
            register(tenant, "ws-a", "storage-a");
            grant(tenant, "ws-a", "actor-a", true);
        }
        String body = bound
                ? "{\"agent_id\":\"qwen-code\",\"workspace\":{\"workspace_id\":\"ws-a\"}}"
                : "{\"agent_id\":\"qwen-code\"}";
        var created = mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.capabilities").isMap())
                .andExpect(jsonPath("$.capabilities.foreground_shell").doesNotHaveJsonPath())
                .andReturn();
        String session = mapper.readTree(created.getResponse().getContentAsString()).get("id").asText();
        assertThat(store.requireSession(tenant, session).toolProfile())
                .isEqualTo(bound ? "hosted-workspace-files/1" : null);
        mvc.perform(get("/v1/agents/sessions/" + session)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.capabilities").isMap())
                .andExpect(jsonPath("$.capabilities.foreground_shell").doesNotHaveJsonPath());
        mvc.perform(post("/api/agent/web-shell/v1/sessions/get")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + session + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.capabilities").isMap())
                .andExpect(jsonPath("$.capabilities.foregroundShell").doesNotHaveJsonPath());
    }

    @Test
    void confinedShellFlagChangesPreserveReplayButBlockFreshTurns() {
        String tenant = UUID.randomUUID().toString();
        String actor = "actor-a";
        String workspace = "ws-shell";
        String storage = "storage-shell";
        register(tenant, workspace, storage, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, workspace, actor, true);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        properties.getRuntimeBroker().setProviderOptions(Map.of("private-rootfs", "/private-root-fixture"));
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, storage, "/workspace")));
        var rules = new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules();
        var enabled = VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, rules);
        var tx = new TransactionTemplate(transactionManager);
        String digest = "sha256:" + "a".repeat(64);
        String discoveredProfile = tx.execute(status -> enabled.creationToolProfile(tenant, actor, "qwen-code", null, workspace));
        assertThat(discoveredProfile).isEqualTo(WorkspaceToolProfiles.CONFINED_SHELL);
        String session = tx.execute(status -> enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant).actorId(actor).agentId("qwen-code")
                .idempotencyKey("confined").requestDigest(digest)
                .selection(new WorkspaceSelection(workspace, ".")).build())).sessionId();
        assertThat(enabled.requireSession(tenant, session).toolProfile()).isEqualTo(WorkspaceToolProfiles.CONFINED_SHELL);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "go"));
        var original = tx.execute(status -> enabled.insertTurnCommand(tenant, "SUBMIT_INPUT",
                "original", digest, session, input, digest, actor));
        properties.getHarness().setWorkspaceShellEnabled(false);
        var disabled = VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, rules);
        assertThat(tx.execute(status -> disabled.insertTurnCommand(tenant, "SUBMIT_INPUT",
                "original", digest, session, input, digest, actor)).turnId()).isEqualTo(original.turnId());
        assertThatThrownBy(() -> tx.execute(status -> disabled.insertTurnCommand(tenant, "SUBMIT_INPUT",
                "fresh", digest, session, input, digest, actor)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"default", "auto-edit"})
    void shellFlagChangesPreserveCreationAndTurnReplayButBlockFreshWorkAndLifecycle(String mode) {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-shell", "storage-shell", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-shell", "actor-a", true);
        grant(tenant, "ws-shell", "reader", false);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode(mode);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage-shell", "/workspace")));
        ManagedAgentStore enabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var transaction = new TransactionTemplate(transactionManager);
        String digest = "sha256:" + "a".repeat(64);
        var selection = new WorkspaceSelection("ws-shell", ".");
        String session = transaction.execute(status -> enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-shell")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(selection)
                .build())).sessionId();
        var initial = transaction.execute(status -> enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("initial-shell")
                .requestDigest(digest)
                .agentId("qwen-code")
                .input(List.of(Map.of("type", "text", "text", "initial")))
                .payloadDigest(digest)
                .selection(selection)
                .build()));
        String actorKey = "actor-a";
        for (String id : List.of(session, initial.sessionId())) {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                    + " AND creator_actor_key = ? AND owner_actor_key = ?", Integer.class,
                    tenant, id, actorKey, actorKey)).isEqualTo(1);
            assertThat(enabled.requireSession(tenant, id).toolProfile()).isEqualTo("hosted-workspace-shell/1");
            assertThat(enabled.requireSession(tenant, id).approvalMode()).isEqualTo(mode);
        }
        UnavailableHarnessConnector harness = new UnavailableHarnessConnector() {
            @Override
            public boolean isAvailable() { return true; }
            @Override
            public boolean isWorkspaceFilesAvailable() { return true; }
            @Override
            public boolean supportsInputAttachments() { return true; }
        };
        var coordinator = mock(com.alibaba.qwen.code.managedagent.session.HarnessCoordinator.class);
        ManagedAgentService admitted = new ManagedAgentService(enabled, new RequestDigests(), coordinator, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        var original = transaction.execute(status -> admitted.submitTurn(tenant, "actor-a", "original", session, input));
        assertThat(admitted.getPublicSession(tenant, "actor-a", session).capabilities().foregroundShell()).isTrue();
        properties.getHarness().setWorkspaceShellEnabled(false);
        ManagedAgentStore disabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        ManagedAgentService stopped = new ManagedAgentService(disabled, new RequestDigests(), coordinator, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(transaction.execute(status -> disabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-shell")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(selection)
                .build())).sessionId())
                .isEqualTo(session);
        assertThat(transaction.execute(status -> stopped.submitTurn(tenant, "actor-a", "original", session, input)).turnId())
                .isEqualTo(original.turnId());
        assertThatThrownBy(() -> transaction.execute(status -> stopped.submitTurn(tenant, "actor-a", "fresh", session, input)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> stopped.submitTurn(tenant, "reader", "original", session, input))
                .isInstanceOf(ManagedAgentException.class);
        var capabilities = stopped.getWebShellSession(tenant, "actor-a", session).capabilities();
        assertThat(capabilities.workspaceTurns()).isTrue();
        assertThat(capabilities.inputAttachments()).isTrue();
        assertThat(capabilities.foregroundShell()).isFalse();
        assertThat(capabilities.sessionClose()).isFalse();
        assertThat(capabilities.sessionDelete()).isFalse();
        var cancellation = transaction.execute(status -> stopped.cancelTurn(tenant, "actor-a", "cancel", session, original.turnId()));
        assertThat(cancellation.turnId()).isEqualTo(original.turnId());
        assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND turn_id = ?",
                String.class, tenant, original.turnId())).isEqualTo("CANCELLING");
        verify(coordinator).cancel(tenant, session, original.turnId());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isEqualTo(1);
        for (String state : List.of("ACTIVE", "CLOSED", "ARCHIVED")) {
            jdbc.update("UPDATE ma_session SET status = ? WHERE tenant_id = ? AND session_id = ?", state, tenant, session);
            for (var kind : List.of(com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind.CLOSE,
                    com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind.ARCHIVE,
                    com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind.DELETE)) {
                assertThatThrownBy(() -> transaction.execute(status -> disabled.beginWorkspaceLifecycle(tenant, session,
                        kind, "actor-a", digest, state + kind, digest, true, 1))).isInstanceOf(ManagedAgentException.class);
            }
            assertThatThrownBy(() -> transaction.execute(status -> disabled.unarchiveWorkspaceSession(tenant, session,
                    "actor-a", "unarchive-" + state, digest))).isInstanceOf(ManagedAgentException.class);
            var read = stopped.getPublicSession(tenant, "actor-a", session).capabilities();
            assertThat(read.sessionArchive()).isFalse();
            assertThat(read.sessionUnarchive()).isFalse();
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND session_id = ?"
                + " AND operation_kind NOT IN ('SUBMIT_INPUT', 'CANCEL')", Integer.class, tenant, session)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND session_id = ?"
                + " AND operation_kind IN ('SUBMIT_INPUT', 'CANCEL')", Integer.class, tenant, session)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isEqualTo(2);
        String files = transaction.execute(status -> disabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-files")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(selection)
                .build())).sessionId();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                + " AND creator_actor_key = ? AND owner_actor_key = ?", Integer.class,
                tenant, files, actorKey, actorKey)).isEqualTo(1);
        assertThat(disabled.requireSession(tenant, files).toolProfile()).isEqualTo("hosted-workspace-files/1");
        assertThat(stopped.getPublicSession(tenant, "actor-a", files).capabilities().foregroundShell()).isNull();
        var fileTurn = transaction.execute(status -> stopped.submitTurn(tenant, "actor-a", "files-turn", files, input));
        assertThat(fileTurn).isNotNull();
        // A bound Session whose Workspace files admission is off must not
        // borrow the unbound arm: reds if the workspace()==null guard is
        // deleted from the capability disjunct.
        UnavailableHarnessConnector filesOffAttachments = new UnavailableHarnessConnector() {
            @Override
            public boolean isAvailable() { return true; }
            @Override
            public boolean isWorkspaceFilesAvailable() { return false; }
            @Override
            public boolean supportsInputAttachments() { return true; }
        };
        ManagedAgentService filesOff = new ManagedAgentService(disabled, new RequestDigests(), coordinator, filesOffAttachments, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(filesOff.getWebShellSession(tenant, "actor-a", files).capabilities().inputAttachments()).isFalse();
    }

    @Test
    void migrationFenceBlocksNewTurnsAndMutationsButPreservesReceipts() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-migration", "storage-migration",
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-migration", "actor-a", true);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore enabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var transaction = new TransactionTemplate(transactionManager);
        String digest = "sha256:" + "a".repeat(64);
        String session = transaction.execute(status -> enabled.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-migration")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-migration", "."))
                .build())).sessionId();
        var original = transaction.execute(status -> enabled.insertTurnCommand(tenant, "SUBMIT_TURN",
                "original-turn", digest, session, List.of(Map.of("type", "text", "text", "go")), digest));
        jdbc.update("UPDATE ma_turn SET status = 'SUCCEEDED' WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        transaction.executeWithoutResult(status -> {
            enabled.beginSessionMutation(tenant, "RENAME_SESSION", "original-rename", digest, session,
                    SessionMutationKind.RENAME);
            enabled.completeSessionMutation(tenant, "RENAME_SESSION", "original-rename", session,
                    SessionMutationKind.RENAME, "original", null);
        });
        fenceStorage(tenant, "storage-migration");
        assertThat(transaction.execute(status -> enabled.insertTurnCommand(tenant, "SUBMIT_TURN",
                "original-turn", digest, session, List.of(), digest)).turnId()).isEqualTo(original.turnId());
        assertThat(transaction.execute(status -> enabled.beginSessionMutation(tenant, "RENAME_SESSION",
                "original-rename", digest, session, SessionMutationKind.RENAME)).replayed()).isTrue();
        assertThatThrownBy(() -> transaction.execute(status -> enabled.insertTurnCommand(tenant, "SUBMIT_TURN",
                "new-turn", digest, session, List.of(), digest))).isInstanceOf(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class)
                .hasMessage("Workspace execution authority is unavailable.");
        assertThatThrownBy(() -> transaction.execute(status -> enabled.beginSessionMutation(tenant, "RENAME_SESSION",
                "new-rename", digest, session, SessionMutationKind.RENAME))).isInstanceOf(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class)
                .hasMessage("Workspace execution authority is unavailable.");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT title FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo("original");
    }

    @Test
    void discoveryFiltersBeforePagingAndKeepsDefaultOutsidePage()
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "a-hidden", "physical-a");
        register(tenant, "b-visible", "physical-b");
        register(tenant, "c-readonly", "physical-c");
        register(tenant, "d-default", "physical-d");
        grant(tenant, "a-hidden", "other", true);
        grant(tenant, "b-visible", "actor-a", true);
        grant(tenant, "c-readonly", "actor-a", false);
        grant(tenant, "d-default", "actor-a", true);
        setDefaultWorkspace(tenant, "d-default");
        var response = mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .param("limit", "1"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].id")
                        .value("b-visible"))
                .andExpect(jsonPath("$.data[0].object")
                        .value("agent.workspace"))
                .andExpect(jsonPath("$.data[0].state").value("active"))
                .andExpect(jsonPath("$.default_workspace.id")
                        .value("d-default"))
                .andExpect(jsonPath("$.default_workspace.object")
                        .value("agent.workspace"))
                .andExpect(jsonPath("$.has_more").value(true))
                .andExpect(jsonPath("$.capabilities.workspace_binding")
                        .value(true))
                .andExpect(jsonPath("$.capabilities.workspace_context")
                        .value(false))
                .andReturn();
        assertThat(response.getResponse().getHeader("Cache-Control"))
                .contains("no-store");
        assertThat(response.getResponse().getContentAsString())
                .doesNotContain("physical-b", "config-b-visible",
                        "policy-b-visible");
        String cursor = mapper.readTree(response.getResponse()
                .getContentAsString()).get("next_cursor").asText();
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .param("limit", "1").param("cursor", cursor))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].id")
                        .value("c-readonly"))
                .andExpect(jsonPath("$.data[0].can_create_session")
                        .value(false));
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "other"))
                        .param("limit", "1").param("cursor", cursor))
                .andExpect(status().isBadRequest());
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .param("limit", "2").param("cursor", cursor))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code")
                        .value("invalid_workspace_cursor"));
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(mapper.writeValueAsString(Map.of(
                                "limit", 2, "cursor", cursor))))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code")
                        .value("invalid_workspace_cursor"));
        String longActor = "界".repeat(36);
        grant(tenant, "b-visible", longActor, true);
        grant(tenant, "d-default", longActor, true);
        var longActorPage = mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, longActor))
                        .param("limit", "1"))
                .andExpect(status().isOk()).andReturn();
        String longActorCursor = mapper.readTree(longActorPage.getResponse()
                .getContentAsString()).get("next_cursor").asText();
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, longActor))
                        .param("limit", "1")
                        .param("cursor", longActorCursor))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].id")
                        .value("d-default"));
        mvc.perform(get("/v1/agents/workspaces/a-hidden")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isNotFound());
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"limit\":1}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].workspaceId")
                        .value("b-visible"))
                .andExpect(jsonPath("$.data[0].state").value("active"))
                .andExpect(jsonPath("$.defaultWorkspace.workspaceId")
                        .value("d-default"))
                .andExpect(jsonPath("$.defaultWorkspace.state")
                        .value("active"));
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/get")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"b-visible\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.workspaceId").value("b-visible"))
                .andExpect(jsonPath("$.state").value("active"));
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant))
                .andExpect(status().isUnauthorized());
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor("another-tenant", "actor-a")))
                .andExpect(status().isForbidden());
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING'"
                + " WHERE tenant_id = ? AND workspace_id = ?", tenant,
                "b-visible");
        mvc.perform(get("/v1/agents/workspaces/b-visible")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.id").value("b-visible"))
                .andExpect(jsonPath("$.object").value("agent.workspace"))
                .andExpect(jsonPath("$.state").value("draining"))
                .andExpect(jsonPath("$.can_create_session").value(false));
        jdbc.update("UPDATE ma_workspace SET state = 'REMOVED'"
                + " WHERE tenant_id = ? AND workspace_id = ?", tenant,
                "d-default");
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.default_workspace").value((Object) null));
        jdbc.update("DELETE FROM ma_workspace_access"
                        + " WHERE tenant_id = ? AND workspace_id = ?",
                tenant, "b-visible");
        mvc.perform(get("/v1/agents/workspaces/b-visible")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isNotFound());
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(2))
                .andExpect(jsonPath("$.data[0].id")
                        .value("c-readonly"))
                .andExpect(jsonPath("$.data[1].id")
                        .value("d-default"));
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.length()").value(2))
                .andExpect(jsonPath("$.data[0].workspaceId")
                        .value("c-readonly"))
                .andExpect(jsonPath("$.data[1].workspaceId")
                        .value("d-default"));
    }

    @ParameterizedTest
    @ValueSource(ints = {0, 101})
    void discoveryRejectsOutOfRangePageSizes(int limit) throws Exception {
        String tenant = UUID.randomUUID().toString();
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .param("limit", Integer.toString(limit)))
                .andExpect(status().isBadRequest());
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(mapper.writeValueAsString(Map.of("limit", limit))))
                .andExpect(status().isBadRequest());
    }

    @Test
    void publicCreationPinsSevenFieldBindingAndReplaysAfterRegistryChange()
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        String body = """
                {"agent_id":"qwen-code","input":[],
                 "workspace":{"workspace_id":"ws-a",
                              "cwd_relative":"services/./api"}}
                """;
        var first = mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create-a")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.workspace.workspace_id")
                        .value("ws-a"))
                .andExpect(jsonPath("$.workspace.cwd_relative")
                        .value("services/api"))
                .andReturn();
        String sessionId = mapper.readTree(first.getResponse()
                .getContentAsString()).get("id").asText();
        ContextBinding binding = store.requireSession(tenant, sessionId)
                .workspace();
        assertThat(store.requireSession(tenant, sessionId).toolProfile())
                .isEqualTo("hosted-workspace-files/1");
        assertThat(binding.getTenantId()).isEqualTo(tenant);
        assertThat(binding.getWorkspaceGeneration()).isEqualTo(1);
        assertThat(binding.getStorageId()).isEqualTo("storage-a");
        assertThat(binding.getContextRevision()).isEqualTo(1);
        assertThat(binding.getContextConfigRef()).isEqualTo(
                "sha256:6ed28bc26a1bf7f36cb3943d200ca1352a29fcc5867683a8a62845f1d32d1cab");
        assertThat(binding.getContextDigest()).startsWith("sha256:");
        assertThat(jdbc.queryForObject("SELECT workspace_config_ref FROM"
                + " ma_session WHERE session_id = ?",
                String.class, sessionId)).isEqualTo("config-ws-a");
        assertThat(jdbc.queryForObject("SELECT workspace_policy_ref FROM"
                + " ma_session WHERE session_id = ?",
                String.class, sessionId)).isEqualTo("policy-ws-a");

        jdbc.update("UPDATE ma_workspace SET"
                        + " workspace_generation = 2, state = 'DRAINING'"
                        + " WHERE tenant_id = ? AND workspace_id = ?",
                tenant, "ws-a");
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create-a")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.id").value(sessionId));
        assertThat(store.requireSession(tenant, sessionId).workspace())
                .isEqualTo(binding);
        assertThat(store.requireSession(tenant, sessionId).toolProfile())
                .isEqualTo("hosted-workspace-files/1");
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create-b")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("workspace_unavailable"));
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create-c")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.error.code").value("actor_required"));
    }

    @Test
    void revocationHidesBoundSessionAndBlocksRetry() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        String body = """
                {"agent_id":"qwen-code","input":[],
                 "workspace":{"workspace_id":"ws-a"}}
                """;
        var first = mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isAccepted()).andReturn();
        String sessionId = mapper.readTree(first.getResponse()
                .getContentAsString()).get("id").asText();
        mvc.perform(post("/v1/agents/sessions/" + sessionId + "/events")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "turn")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"type":"agent.session.input.message",
                                 "input":[{"type":"text","text":"hello"}]}
                                """))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("workspace_unavailable"));
        mvc.perform(patch("/v1/agents/sessions/" + sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "rename")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"title\":\"new title\"}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("workspace_unavailable"));
        mvc.perform(get("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].id").value(sessionId));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ?"
                        + " AND session_id = ?", Integer.class, tenant,
                sessionId)).isZero();
        jdbc.update("DELETE FROM ma_workspace_access"
                        + " WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND actor_id = ?", tenant, "ws-a",
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        for (String suffix : List.of("/items", "/events")) {
            mvc.perform(get("/v1/agents/sessions/" + sessionId + suffix)
                            .header(TenantContextFilter.HEADER, tenant)
                            .principal(actor(tenant, "actor-a")))
                    .andExpect(status().isNotFound());
        }
        mvc.perform(post("/api/agent/web-shell/v1/transcript/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(mapper.writeValueAsString(Map.of("sessionId", sessionId))))
                .andExpect(status().isNotFound());
        mvc.perform(get("/v1/agents/sessions/" + sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isNotFound());
        mvc.perform(get("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data").isEmpty());
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "create")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isNotFound());
        // The WebShell create route has no post-service re-read that could
        // mask the replay probe: with the grant revoked, the recorded
        // creation command must answer 404 here, never a 202 replay.
        mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"idempotencyKey":"create",
                                 "agentId":"qwen-code","input":[],
                                 "workspace":{"workspaceId":"ws-a"}}
                                """))
                .andExpect(status().isNotFound());
        mvc.perform(patch("/v1/agents/sessions/" + sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "rename")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"title\":\"new title\"}"))
                .andExpect(status().isNotFound());
        assertThatThrownBy(() -> service.renameSession(tenant, "actor-a",
                "invalid-rename", sessionId, ""))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("session_not_found"));
    }

    @Test
    void aRecordedSubmitAnswersOnlyToAnActorAuthorizedForTheSession() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isAvailable() {
                        return true;
                    }

                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }
                };
        ManagedAgentService service = new ManagedAgentService(gated,
                new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        // The plain store instance is no Spring proxy, so its @Transactional
        // boundaries come from the template.
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        transaction.executeWithoutResult(status -> assertThat(
                service.submitTurn(tenant, "actor-a", "submit", sessionId,
                        input).replayed()).isFalse());
        // The creator's own retry replays the recorded outcome.
        transaction.executeWithoutResult(status -> assertThat(
                service.submitTurn(tenant, "actor-a", "submit", sessionId,
                        input).replayed()).isTrue());

        // A second actor in the same tenant must never see it — not with
        // the same body, and not with a different one (which would turn the
        // 409 into an oracle confirming the key is live).
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.submitTurn(tenant, "actor-b",
                        "submit", sessionId, input))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.submitTurn(tenant, "actor-b",
                        "submit", sessionId, List.of(new InputBlock("text",
                                "other"))))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.submitTurn(tenant, "actor-c",
                        "submit", sessionId, input))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("session_not_found")));
    }

    @Test
    void aBoundRenameReplaysItsRecordedOutcomeAfterTheSessionWasDeleted() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isAvailable() {
                        return true;
                    }

                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }

                    @Override
                    public Attachment createOrLoad(String tenantId,
                            String sessionId, boolean loadExisting) {
                        return new Attachment("boot");
                    }

                    @Override
                    public boolean supportsFencedTitles() {
                        return true;
                    }

                    @Override
                    public void rename(String tenantId, String sessionId,
                            String title) {
                    }
                };
        ManagedAgentService service = new ManagedAgentService(gated,
                new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename", sessionId,
                        "new title").replayed()).isFalse());

        // The delete flow's durable footprint for a bound Session: the
        // operation row records the last-visible status — CLOSED or
        // ARCHIVED, the two pre-delete states a bound delete admits — and
        // the Session row becomes a tombstone.
        recordDelete(tenant, sessionId, "CLOSED");

        // The recorded rename answers with the Session as last visible —
        // its pre-delete status — rather than a 404 or a 409.
        transaction.executeWithoutResult(status -> {
            var replay = service.renameSession(tenant, "actor-a", "rename",
                    sessionId, "new title");
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.body().status()).isEqualTo("closed");
        });

        // The outcome answers only to the Session's own actor: on a
        // tombstone a readable non-creator meets the reads' not-found —
        // workspace_unavailable is the live-Session refusal — and an actor
        // without a grant gets the same not-found.
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-b", "rename", sessionId, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("session_not_found")));
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-c", "rename", sessionId, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("session_not_found")));
    }

    // The settle arm answers a recorded outcome through the same TOCTOU
    // window as the COMPLETED read-back below it: a non-creator OPERATOR
    // whose pre-read missed the recorder's row must meet the same creator
    // gate there, never a 200 the COMPLETED arm refuses with 409.
    @Test
    void theSettleArmKeepsTheCreatorGateForANonCreatorOperator() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isAvailable() {
                        return true;
                    }

                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }

                    @Override
                    public Attachment createOrLoad(String tenantId,
                            String sessionId, boolean loadExisting) {
                        return new Attachment("boot");
                    }

                    @Override
                    public boolean supportsFencedTitles() {
                        return true;
                    }

                    @Override
                    public void rename(String tenantId, String sessionId,
                            String title) {
                    }
                };
        // actor-a settles the rename synchronously; the receipt is COMPLETED
        // before actor-b's raced call below.
        ManagedAgentService recorder = new ManagedAgentService(gated,
                new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        transaction.executeWithoutResult(status -> assertThat(
                recorder.renameSession(tenant, "actor-a", "rename", sessionId,
                        "new title").replayed()).isFalse());
        com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore racing =
                mock(com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore.class,
                        org.mockito.AdditionalAnswers.delegatesTo(gated));
        // actor-b's pre-read misses the row the recorder committed after
        // it in the raced timeline; every later read sees the row.
        java.util.concurrent.atomic.AtomicBoolean preRead =
                new java.util.concurrent.atomic.AtomicBoolean(true);
        org.mockito.Mockito.doAnswer(call -> {
            if (preRead.compareAndSet(true, false)) {
                return java.util.Optional.empty();
            }
            return gated.findCommand(call.getArgument(0),
                    call.getArgument(1), call.getArgument(2));
        }).when(racing).findCommand(
                org.mockito.ArgumentMatchers.anyString(),
                org.mockito.ArgumentMatchers.anyString(),
                org.mockito.ArgumentMatchers.anyString());
        ManagedAgentService settleService = new ManagedAgentService(racing,
                new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        // Through the settle arm: the live-Session creator refusal, not a
        // 200 carrying the recorder's outcome. The pre-read missed the row,
        // so the settlement's own replay-owner gate must refuse actor-b.
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> settleService.renameSession(tenant,
                        "actor-b", "rename", sessionId, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus()).isEqualTo(409);
                            assertThat(error.getCode())
                                    .isEqualTo("workspace_unavailable");
                        }));
        assertThat(store.findCommand(tenant, "RENAME_SESSION", "rename")
                .orElseThrow().status()).isEqualTo("COMPLETED");
        // The COMPLETED arm answers the identical request identically.
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> settleService.renameSession(tenant,
                        "actor-b", "rename", sessionId, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus()).isEqualTo(409);
                            assertThat(error.getCode())
                                    .isEqualTo("workspace_unavailable");
                        }));
        // The recorder still replays its own completed outcome.
        transaction.executeWithoutResult(status -> {
            var replay = settleService.renameSession(tenant, "actor-a",
                    "rename", sessionId, "new title");
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.body().metadata().get("title"))
                    .isEqualTo("new title");
        });
    }

    // The grant-less arm of the rename replay gate: with the key recorded
    // as a completed rename of the Session, every title shape — over-long,
    // blank, control-bearing — must answer the same 404 a fresh key
    // answers, never the invalid_title the digest evaluation would throw
    // ahead of the actor gates.
    @Test
    void aRecordedRenameAnswers404ToAGrantlessActorForEveryTitleShape() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isAvailable() {
                        return true;
                    }

                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }

                    @Override
                    public Attachment createOrLoad(String tenantId,
                            String sessionId, boolean loadExisting) {
                        return new Attachment("boot");
                    }

                    @Override
                    public boolean supportsFencedTitles() {
                        return true;
                    }

                    @Override
                    public void rename(String tenantId, String sessionId,
                            String title) {
                    }
                };
        ManagedAgentService service = new ManagedAgentService(gated,
                new RequestDigests(), mock(HarnessCoordinator.class), harness,
                registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename", sessionId,
                        "new title").replayed()).isFalse());

        // actor-z holds no grant row at all: the recorded key and a fresh
        // key answer alike for every title shape.
        for (String title : new String[] {"t".repeat(300), "",
                "bad\ntitle", "new title"}) {
            assertNotFound(service, transaction, tenant, sessionId, "rename",
                    title);
            assertNotFound(service, transaction, tenant, sessionId, "fresh",
                    title);
        }
    }

    private void assertNotFound(ManagedAgentService service,
            TransactionTemplate transaction, String tenant, String sessionId,
            String key, String title) {
        transaction.executeWithoutResult(status -> assertThatThrownBy(
                () -> service.renameSession(tenant, "actor-z", key, sessionId,
                        title))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(HttpStatus.NOT_FOUND.value());
                    assertThat(error.getCode())
                            .isEqualTo("session_not_found");
                }));
    }

    // The rename key is tenant-global — its SESSION_COMMAND receipt is
    // keyed by (tenant, operation, idempotency key), with no session and no
    // actor — so a key actor-a's Session X consumed is not actor-b's request
    // for his own Session Y, and the replay probe must not fire on it. The
    // fall-through answers idempotency_conflict, which tells the client to
    // retry under a fresh key; the pre-guard probe instead ran the actor
    // gate against the recorded Session X and answered session_not_found for
    // a Session that exists and is actor-b's.
    @Test
    void aKeyConsumedByAnotherSessionAnswersIdempotencyConflict() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        register(tenant, "ws-b", "storage-b",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-b", "actor-b", true);
        String sessionX = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-x")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build()).sessionId();
        String sessionY = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-b")
                .idempotencyKey("create-y")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-b", "."))
                .build()).sessionId();
        ManagedAgentService service = boundServiceWithWorkingHarness();
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename", sessionX,
                        "new title").replayed()).isFalse());

        // Same key and same title, but a different Session: not the
        // recorded request, so no replay — and Y keeps its title.
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-b", "rename", sessionY, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getCode())
                                    .isEqualTo("idempotency_conflict");
                            assertThat(error.getStatus())
                                    .isEqualTo(HttpStatus.CONFLICT.value());
                        }));
        assertThat(jdbc.queryForObject(
                "SELECT title FROM ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?",
                String.class, tenant, sessionY)).isNull();
    }

    // The recorded rename's actor gate covers the UNFINISHED row too, not
    // only the completed outcome: the settlement compares key, Session and
    // digest, never the actor, so without the gate a non-recorder OPERATOR
    // replaying the key while the row is PENDING would settle the recorder's
    // command to COMPLETED and answer 200 replayed — the recorded outcome
    // the contract reserves for the actor who recorded it.
    @Test
    void aPendingRenameReplayKeepsTheRecorderGate() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentService service = boundServiceWithWorkingHarness();
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        // The recorder's unfinished row, written exactly as the service
        // writes it but never driven to completion. The autowired store
        // runs the default workspace-disabled profile, whose rename gate
        // refuses, so the row is written through an enabled one.
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String digest = new RequestDigests().digest(Map.of("sessionId",
                sessionId, "title", "new title"));
        transaction.executeWithoutResult(status -> gated.beginSessionMutation(
                tenant, "RENAME_SESSION", "rename", digest, sessionId,
                SessionMutationKind.RENAME, "actor-a"));

        // The non-recorder OPERATOR's same-title replay meets the same
        // refusal the completed outcome answers, and the recorder's row
        // stays untouched.
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-b", "rename", sessionId, "new title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus())
                                    .isEqualTo(HttpStatus.CONFLICT.value());
                            assertThat(error.getCode())
                                    .isEqualTo("workspace_unavailable");
                        }));
        assertThat(jdbc.queryForObject("SELECT state FROM"
                        + " ma_request_receipt WHERE namespace ="
                        + " 'SESSION_COMMAND' AND tenant_id = ?"
                        + " AND operation = 'RENAME_SESSION'"
                        + " AND idempotency_key = ?", String.class,
                tenant, "rename")).isEqualTo("PENDING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_operation WHERE operation_kind = 'RENAME'"
                        + " AND tenant_id = ? AND session_id = ?",
                Integer.class, tenant, sessionId)).isZero();

        // The recorder's own retry resumes the settlement to completion.
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename", sessionId,
                        "new title").replayed()).isTrue());
        assertThat(jdbc.queryForObject("SELECT title FROM"
                        + " ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, tenant,
                sessionId)).isEqualTo("new title");
    }

    // A different-title replay of the same unfinished row answers the
    // uniform refusal too: without the gate, beginSessionMutation's
    // idempotency_conflict names the live key the answer must keep hidden.
    @Test
    void aPendingRenameReplayWithADifferentTitleKeepsTheUniformRefusal() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a",
                        "."))
                .build())
                .sessionId();
        ManagedAgentService service = boundServiceWithWorkingHarness();
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String digest = new RequestDigests().digest(Map.of("sessionId",
                sessionId, "title", "new title"));
        transaction.executeWithoutResult(status -> gated.beginSessionMutation(
                tenant, "RENAME_SESSION", "rename", digest, sessionId,
                SessionMutationKind.RENAME, "actor-a"));

        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-b", "rename", sessionId, "other title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus())
                                    .isEqualTo(HttpStatus.CONFLICT.value());
                            assertThat(error.getCode())
                                    .isEqualTo("workspace_unavailable");
                        }));
    }

    @Test
    void retryOfOmittedSelectionKeepsOriginalDefault() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        register(tenant, "ws-b", "storage-b");
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-b", "actor-a", true);
        setDefaultWorkspace(tenant, "ws-a");
        var first = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("key")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .build());
        setDefaultWorkspace(tenant, "ws-b");
        var retry = store.replayWorkspaceSessionCommand(tenant, "actor-a",
                "key", "sha256:" + "a".repeat(64));
        assertThat(retry.sessionId()).isEqualTo(first.sessionId());
        assertThat(store.requireSession(tenant, first.sessionId())
                .workspace().getWorkspaceId()).isEqualTo("ws-a");
        var second = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("new-key")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .build());
        assertThat(store.requireSession(tenant, second.sessionId())
                .workspace().getWorkspaceId()).isEqualTo("ws-b");
        assertThatThrownBy(() -> store.replayWorkspaceSessionCommand(tenant,
                "actor-a", "key", "sha256:" + "b".repeat(64)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("idempotency_conflict"));
    }

    @Test
    void boundRetriesReplayBeforeCheckingTheRevision() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        WorkspaceSelection selection = new WorkspaceSelection("ws-a", ".");
        String digest = "sha256:" + "a".repeat(64);
        var first = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("key")
                .requestDigest(digest)
                .agentId("qwen-code")
                .requestedRevision("1")
                .selection(selection)
                .build());
        ManagedAgentProperties changed = new ManagedAgentProperties();
        changed.setAgentRevision("2");
        ManagedAgentStore upgraded = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, changed, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());

        assertThat(upgraded.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("key")
                .requestDigest(digest)
                .agentId("qwen-code")
                .requestedRevision("1")
                .selection(selection)
                .build()).sessionId()).isEqualTo(first.sessionId());
        assertThatThrownBy(() -> upgraded.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("new-key")
                .requestDigest(digest)
                .agentId("qwen-code")
                .requestedRevision("1")
                .selection(selection)
                .build()))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("unsupported_feature"));
    }

    @Test
    void storeCannotCreateOrDispatchBoundTurnsWhenServiceIsBypassed() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        var selection = new WorkspaceSelection("ws-a", ".");
        List<Map<String, Object>> input = List.of(
                Map.of("type", "text", "text", "go"));
        assertThatThrownBy(() -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("nonempty")
                .requestDigest("digest")
                .agentId("qwen-code")
                .input(input)
                .payloadDigest("payload")
                .selection(selection)
                .build()))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        var created = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("empty")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(selection)
                .build());
        String sessionId = created.sessionId();
        assertThatThrownBy(() -> store.insertTurnCommand(tenant, "SUBMIT",
                "turn", "digest", sessionId, input, "payload"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> store.insertCancelCommand(tenant, "CANCEL",
                "cancel", "digest", sessionId, "turn-id"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> store.beginSessionMutation(tenant,
                "RENAME", "rename", "digest", sessionId,
                SessionMutationKind.RENAME))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> store.completeSessionMutation(tenant,
                "RENAME", "rename", sessionId, SessionMutationKind.RENAME,
                "new title", "boot"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_turn WHERE tenant_id = ?",
                Integer.class, tenant)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ?",
                Integer.class, tenant)).isZero();
    }

    // An out-of-enum stored role — reachable only by an out-of-band write
    // past V53's CHECK — fails closed at the unfiltered role reads: the
    // plain access read answers NONE (the invisible-404 shape a caller
    // already meets below a valid role) and creation keeps its domain
    // 404, instead of a valueOf IllegalArgumentException surfacing a 500.
    @Test
    void anOutOfEnumStoredRoleFailsClosedAtEveryRoleRead() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        String digest = "sha256:" + "a".repeat(64);
        store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build());
        jdbc.update("ALTER TABLE ma_workspace_access DROP CONSTRAINT ck_ma_access_role");
        try {
            jdbc.update("UPDATE ma_workspace_access SET role = 'BROKEN'"
                            + " WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                    tenant, "ws-a", "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
            assertThat(registry.accessOf(tenant, "actor-a", "ws-a"))
                    .isEqualTo(com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess.NONE);
            assertThat(registry.canRead(tenant, "actor-a", "ws-a")).isFalse();
            assertRefused(() -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor-a")
                    .idempotencyKey("create-2")
                    .requestDigest(digest)
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection("ws-a", "."))
                    .build()),
                    "workspace_not_found");
        } finally {
            jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'"
                            + " WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                    tenant, "ws-a", "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
            String constraint = com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.ddl()
                    .lines().filter(line -> line.contains("CONSTRAINT ck_ma_access_role CHECK"))
                    .findFirst().orElseThrow().trim().replaceFirst(",$", "");
            jdbc.update("ALTER TABLE ma_workspace_access ADD " + constraint);
        }
    }

    @Test
    void aSessionWithNoPersistedOwnerFailsClosed() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String digest = "sha256:" + "a".repeat(64);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        jdbc.update("UPDATE ma_session SET owner_actor_key ="
                + " NULL, creator_actor_key = NULL WHERE tenant_id = ?"
                + " AND session_id = ?", tenant, sessionId);
        assertThat(registry.isSessionOwner(tenant, "actor-a", sessionId))
                .isFalse();
        assertThat(registry.isSessionOwner(tenant, "actor-b", sessionId))
                .isFalse();
    }

    @Test
    void enabledStoreAdmitsALaterTurnForTheBoundSessionCreator() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        String digest = "sha256:" + "a".repeat(64);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        List<Map<String, Object>> input = List.of(
                Map.of("type", "text", "text", "again"));

        // The creator lookup gates the service; other readers are not creators.
        assertThat(registry.createdSession(tenant, "actor-a", sessionId))
                .isTrue();
        assertThat(registry.createdSession(tenant, "actor-b", sessionId))
                .isFalse();
        assertThat(registry.createdSession(UUID.randomUUID().toString(),
                "actor-a", sessionId)).isFalse();
        // The lookup pins this Session, not any bound Session the actor
        // created in the tenant: actor-b's own Session does not admit
        // actor-a, and vice versa.
        String otherSession = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-b")
                .idempotencyKey("create-b")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        assertThat(registry.createdSession(tenant, "actor-a", otherSession))
                .isFalse();

        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        var admission = transaction.execute(status ->
                gated.insertTurnCommand(tenant, "SUBMIT", "later", digest,
                        sessionId, input, digest));
        assertThat(admission.sessionId()).isEqualTo(sessionId);
        assertThat(admission.turnId()).isNotBlank();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_turn WHERE tenant_id = ?"
                        + " AND session_id = ?",
                Integer.class, tenant, sessionId)).isEqualTo(1);
        // Unarchive stays gated for bound Sessions even under the opt-in.
        // It throws before any command row is written, so the rename probe
        // after it cannot collide with a leftover PENDING operation.
        assertThatThrownBy(() -> transaction.execute(status ->
                gated.beginSessionMutation(tenant, "UNARCHIVE_SESSION",
                        "unarchive-1", digest, sessionId,
                        SessionMutationKind.UNARCHIVE)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        // Rename is the one lifecycle-adjacent mutation the enabled store
        // opens for a bound Session: it begins PENDING and completes with
        // the new title.
        var rename = transaction.execute(status ->
                gated.beginSessionMutation(tenant, "RENAME_SESSION",
                        "rename-1", digest, sessionId,
                        SessionMutationKind.RENAME));
        assertThat(rename.status()).isEqualTo("PENDING");
        assertThat(transaction.execute(status ->
                gated.completeSessionMutation(tenant, "RENAME_SESSION",
                        "rename-1", sessionId, SessionMutationKind.RENAME,
                        "renamed title", "boot")).title())
                .isEqualTo("renamed title");
        // Cancel stays open for a bound Session under the opt-in.
        assertThat(gated.insertCancelCommand(tenant, "CANCEL", "cancel-1",
                digest, sessionId, admission.turnId()).turnId())
                .isEqualTo(admission.turnId());
    }

    @Test
    void boundLaterTurnAdmissionReadsTheAgentPinAndFrozenProfile() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        String digest = "sha256:" + "a".repeat(64);
        // A Session pinned to a compiled stored definition (D8c-1) passes
        // the later-Turn gate exactly like qwen-code.
        String agentId = "agent_" + "b".repeat(32);
        new JdbcManagedAgentDefinitionStore(jdbc, new RequestDigests()).create(tenant, "def",
                "def-digest", agentId, "c".repeat(64),
                "{\"model\":{},\"instructions\":\"\","
                        + "\"tools\":[{\"type\":\"hosted_profile\","
                        + "\"profile\":\"hosted-workspace-files/1\"}],"
                        + "\"permission_policy\":{}}", 1L);
        String pinnedId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest(digest)
                .agentId(agentId)
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        // A Session whose snapshotted profile refs are not the frozen pair
        // is refused too, even with the qwen-code agent.
        register(tenant, "ws-drift", "storage-drift");
        grant(tenant, "ws-drift", "actor-a", true);
        String driftedId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-drift")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-drift", "."))
                .build())
                .sessionId();
        String controlId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create-control")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        UnavailableHarnessConnector enabledHarness =
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }
                };
        ManagedAgentService enabled = new ManagedAgentService(store,
                new RequestDigests(), null, enabledHarness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());

        assertThat(enabled.getWebShellSession(tenant, "actor-a", pinnedId)
                .capabilities().workspaceTurns()).isTrue();
        assertThat(enabled.getWebShellSession(tenant, "actor-a", driftedId)
                .capabilities().workspaceTurns()).isFalse();
        assertThatThrownBy(() -> enabled.submitTurn(tenant, "actor-a",
                "later", driftedId,
                List.of(new InputBlock("text", "go"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable"));
        // The same shape on the frozen profile with the qwen-code agent
        // stays admitted.
        assertThat(enabled.getWebShellSession(tenant, "actor-a", controlId)
                .capabilities().workspaceTurns()).isTrue();
        ManagedAgentService disabled = new ManagedAgentService(store,
                new RequestDigests(), null, new UnavailableHarnessConnector(), registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(disabled.getWebShellSession(tenant, "actor-a", controlId)
                .capabilities().workspaceTurns()).isFalse();
    }

    @Test
    void aFailedTitleNotificationStillCompletesTheRenameAndAdmitsTheNextOne() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        String digest = "sha256:" + "a".repeat(64);
        String sessionId = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest(digest)
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        // A Harness that lost the Session answers the notification with a
        // 4xx (a HarnessHttpFailure). The notification is best-effort, so the
        // rename still completes synchronously.
        HarnessHttpFailure lost = mock(HarnessHttpFailure.class);
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector() {
                    private int renames;

                    @Override
                    public boolean isAvailable() {
                        return true;
                    }

                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return true;
                    }

                    @Override
                    public Attachment createOrLoad(String tenantId,
                            String sessionId, boolean loadExisting) {
                        return new Attachment("boot");
                    }

                    @Override
                    public boolean supportsFencedTitles() {
                        return true;
                    }

                    @Override
                    public void rename(String tenantId, String sessionId,
                            String title) {
                        if (renames++ == 0) {
                            throw lost;
                        }
                    }
                };
        ManagedAgentService service = new ManagedAgentService(gated,
                new RequestDigests(), null, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);

        // The lost notification never fails the request: the SQL title is
        // already durable, so the rename answers 200 and its receipt completes.
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename-1", sessionId,
                        "first").replayed()).isFalse());
        assertThat(jdbc.queryForObject("SELECT title FROM"
                        + " ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, tenant,
                sessionId)).isEqualTo("first");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_request_receipt WHERE namespace = 'SESSION_COMMAND'"
                        + " AND tenant_id = ? AND operation = 'RENAME_SESSION' AND idempotency_key = ?",
                String.class, tenant, "rename-1")).isEqualTo("COMPLETED");
        // No pending row survives to wedge a fresh key on session_operation_active.
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ?"
                        + " AND session_id = ? AND state = 'PENDING'",
                Integer.class, tenant, sessionId)).isZero();

        transaction.executeWithoutResult(status -> service.renameSession(
                tenant, "actor-a", "rename-2", sessionId, "second"));
        assertThat(jdbc.queryForObject("SELECT title FROM"
                        + " ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, tenant,
                sessionId)).isEqualTo("second");
    }

    @Test
    void enabledCreationRefusesPolicyDriftAndAnotherTenantsMount() {
        String tenant = UUID.randomUUID().toString();
        String otherTenant = UUID.randomUUID().toString();
        // Each Workspace differs from the admitted one in exactly one guard.
        register(tenant, "ws-valid", "storage-valid",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        register(tenant, "ws-policy", "storage-policy",
                WorkspaceExecutionProfile.CONFIG_REF,
                "preapproved-workspace-tools/2");
        register(tenant, "ws-tenant", "storage-shared",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        for (String workspace : List.of("ws-valid", "ws-policy", "ws-tenant")) {
            grant(tenant, workspace, "actor-a", true);
        }
        ManagedAgentProperties enabled = new ManagedAgentProperties();
        enabled.getHarness().setWorkspaceFilesEnabled(true);
        enabled.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                        tenant, "storage-valid", "/unused/valid"),
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                        tenant, "storage-policy", "/unused/policy"),
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                        otherTenant, "storage-shared", "/unused/shared")));
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, enabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        // An unproxied store has no @Transactional; creation resolves the
        // Workspace only inside a transaction, as the Spring bean provides.
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        List<Map<String, Object>> input = List.of(
                Map.of("type", "text", "text", "go"));
        String digest = "sha256:" + "a".repeat(64);

        for (String workspace : List.of("ws-policy", "ws-tenant")) {
            // Captured first so the label survives when nothing is thrown.
            Throwable thrown = catchThrowable(() -> transaction.execute(status ->
                    gated.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                            .tenantId(tenant)
                            .actorId("actor-a")
                            .idempotencyKey(workspace)
                            .requestDigest(digest)
                            .agentId("qwen-code")
                            .input(input)
                            .payloadDigest(digest)
                            .selection(new WorkspaceSelection(workspace, "."))
                            .build())));
            assertThat(thrown).as(workspace)
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        // The store's message, not the registry's "Workspace is
                        // unavailable.", ties the refusal to the store guard.
                        assertThat(error.getMessage()).isEqualTo(
                                "Hosted Workspace execution is not available.");
                        assertThat(error.getStatus())
                                .isEqualTo(HttpStatus.CONFLICT.value());
                        assertThat(error.getCode())
                                .isEqualTo("workspace_unavailable");
                    });
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_session WHERE tenant_id = ?",
                Integer.class, tenant)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_turn WHERE tenant_id = ?",
                Integer.class, tenant)).isZero();

        // The same store admits the Workspace that passes every guard, so the
        // refusals above come from the policy and mount-tenant checks alone.
        assertThat(transaction.execute(status ->
                gated.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId("actor-a")
                        .idempotencyKey("ws-valid")
                        .requestDigest(digest)
                        .agentId("qwen-code")
                        .input(input)
                        .payloadDigest(digest)
                        .selection(new WorkspaceSelection("ws-valid", "."))
                        .build()))
                .sessionId()).isNotBlank();
    }

    @Test
    void webShellCreationIsMetadataOnlyUntilExecutionIsWired()
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        var created = mvc.perform(post(
                        "/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"idempotencyKey":"web-create",
                                 "agentId":"qwen-code","input":[],
                                 "workspace":{"workspaceId":"ws-a",
                                              "cwdRelative":"services/./api"}}
                                """))
                .andExpect(status().isAccepted())
                .andReturn();
        String sessionId = mapper.readTree(created.getResponse()
                .getContentAsString()).get("sessionId").asText();
        assertThat(store.requireSession(tenant, sessionId).toolProfile())
                .isEqualTo("hosted-workspace-files/1");
        mvc.perform(post("/api/agent/web-shell/v1/sessions/get")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + sessionId + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.workspace.workspaceId")
                        .value("ws-a"))
                .andExpect(jsonPath("$.workspace.cwdRelative").value("services/api"))
                // The opt-in is off and the 3-arg registration's profile
                // refs are drifted, so the refusal is over-determined and
                // cannot isolate the isWorkspaceFilesAvailable clause.
                .andExpect(jsonPath("$.capabilities.workspaceTurns")
                        .value(false));
        mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"idempotencyKey":"web-turn",
                                 "agentId":"qwen-code",
                                 "input":[{"type":"text","text":"go"}],
                                 "workspace":{"workspaceId":"ws-a"}}
                                """))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("workspace_unavailable"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_session WHERE tenant_id = ?",
                Integer.class, tenant)).isEqualTo(1);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void rejectsIdempotencyKeyReuseAcrossCreationShapes(boolean boundFirst)
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        String unbound = "{\"agent_id\":\"qwen-code\"}";
        String bound = """
                {"agent_id":"qwen-code","workspace":{"workspace_id":"ws-a"}}
                """;
        for (int attempt = 0; attempt < 2; attempt++) {
            String body = (attempt == 0) == boundFirst ? bound : unbound;
            var response = mvc.perform(post("/v1/agents/sessions")
                    .header(TenantContextFilter.HEADER, tenant)
                    .header("Idempotency-Key", "same-key")
                    .principal(actor(tenant, "actor-a"))
                    .contentType(MediaType.APPLICATION_JSON).content(body));
            if (attempt == 0) {
                response.andExpect(status().isAccepted());
            } else {
                response.andExpect(status().isConflict())
                        .andExpect(jsonPath("$.error.code").value("idempotency_conflict"));
            }
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session"
                + " WHERE tenant_id = ?", Integer.class, tenant)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT tool_profile FROM ma_session"
                + " WHERE tenant_id = ?", String.class, tenant))
                .isEqualTo(boundFirst ? "hosted-workspace-files/1" : null);
    }

    @Test
    void concurrentCreationShapesCannotBothCommit() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        CyclicBarrier start = new CyclicBarrier(2);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var futures = List.of(false, true).stream().map(bound -> executor.submit(() -> {
                start.await();
                try {
                    if (bound) {
                        store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                                .tenantId(tenant)
                                .actorId("actor-a")
                                .idempotencyKey("key")
                                .requestDigest("bound-digest")
                                .agentId("qwen-code")
                                .selection(new WorkspaceSelection("ws-a", "."))
                                .build());
                    } else {
                        store.insertSessionCommand(tenant, "CREATE_SESSION", "key",
                                "legacy-digest", "qwen-code", null, null, List.of(), null);
                    }
                    return "created";
                } catch (ManagedAgentException error) {
                    return error.getCode();
                }
            })).toList();
            assertThat(List.of(futures.get(0).get(5, TimeUnit.SECONDS),
                    futures.get(1).get(5, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder("created", "idempotency_conflict");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session"
                + " WHERE tenant_id = ?", Integer.class, tenant)).isEqualTo(1);
    }

    @Test
    void changingWorkspaceIntentConflictsAndActorsKeepSeparateReceipts()
            throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        register(tenant, "ws-b", "storage-b");
        grant(tenant, "ws-a", "actor-a", true);
        grant(tenant, "ws-a", "actor-b", true);
        grant(tenant, "ws-b", "actor-a", true);
        for (String actorId : List.of("actor-a", "actor-b")) {
            mvc.perform(post("/v1/agents/sessions")
                            .header(TenantContextFilter.HEADER, tenant)
                            .header("Idempotency-Key", "same-key")
                            .principal(actor(tenant, actorId))
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("""
                                    {"agent_id":"qwen-code",
                                     "workspace":{"workspace_id":"ws-a"}}
                                    """))
                    .andExpect(status().isAccepted());
        }
        for (Map<String, String> workspace : List.of(
                Map.of("workspace_id", "ws-b"),
                Map.of("workspace_id", "ws-a", "cwd_relative", "src"))) {
            mvc.perform(post("/v1/agents/sessions")
                            .header(TenantContextFilter.HEADER, tenant)
                            .header("Idempotency-Key", "same-key")
                            .principal(actor(tenant, "actor-a"))
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(mapper.writeValueAsString(Map.of(
                                    "agent_id", "qwen-code", "workspace", workspace))))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code").value("idempotency_conflict"));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session"
                + " WHERE tenant_id = ?", Integer.class, tenant)).isEqualTo(2);
    }

    @Test
    void rejectsNullWorkspaceOnBothCreationRoutes() throws Exception {
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, "tenant-null")
                        .header("Idempotency-Key", "null")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\",\"workspace\":null}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
        mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, "tenant-null")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"agentId":"qwen-code","idempotencyKey":"null",
                                 "workspace":null}
                                """))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
    }

    @Test
    void rejectsMissingGrantsCreateDenialAndRemovedWorkspace() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        var selection = new WorkspaceSelection("ws-a", ".");
        assertCreateError(tenant, selection, "workspace_not_found");
        grant(tenant, "ws-a", "actor-a", false);
        assertCreateError(tenant, selection, "workspace_forbidden");
        jdbc.update("DELETE FROM ma_workspace_access"
                + " WHERE tenant_id = ?", tenant);
        assertCreateError(tenant, selection, "workspace_not_found");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                + " workspace_id, actor_id, role) VALUES (?, 'ws-a', ?,"
                + " 'OPERATOR')", tenant,
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_workspace SET state = 'REMOVED'"
                + " WHERE tenant_id = ?", tenant);
        assertCreateError(tenant, selection, "workspace_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session"
                + " WHERE tenant_id = ?", Integer.class, tenant)).isZero();
    }

    @Test
    void handoverMovesReplayAuthorityButPreservesTheRecorder() {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "recipient", true);
        grant(tenant, "ws-a", "recorder", true);
        ManagedAgentService enabled = boundServiceWithWorkingHarness();
        enabled.renameSession(tenant, "actor-a", "before", session, "Original");
        enabled.handoverSession(tenant, "actor-a", "transfer", session, "recipient");
        assertThat(enabled.renameSession(tenant, "actor-a", "before", session, "Original").replayed()).isTrue();
        assertThat(enabled.renameSession(tenant, "recipient", "before", session, "Original").replayed()).isTrue();

        enabled.renameSession(tenant, "recorder", "rename", session, "Updated");
        String digest = new RequestDigests().digest(Map.of("sessionId", session, "title", "Updated"));
        assertRefused(() -> store.settleRenameSync(tenant, "rename", digest, session, "Updated", "actor-a"),
                "workspace_unavailable");
        var input = List.of(new InputBlock("text", "go"));
        String turn = enabled.submitTurn(tenant, "recorder", "submit", session, input).turnId();
        enabled.cancelTurn(tenant, "recorder", "cancel", session, turn);
        for (String actor : List.of("recipient", "recorder")) {
            assertThat(enabled.renameSession(tenant, actor, "rename", session, "Updated").replayed()).isTrue();
            assertThat(enabled.submitTurn(tenant, actor, "submit", session, input).replayed()).isTrue();
            assertThat(enabled.cancelTurn(tenant, actor, "cancel", session, turn).replayed()).isTrue();
        }
        assertRefused(() -> enabled.renameSession(tenant, "actor-a", "rename", session, "Updated"), "workspace_unavailable");
        assertRefused(() -> enabled.submitTurn(tenant, "actor-a", "submit", session, input), "workspace_unavailable");
        assertRefused(() -> enabled.cancelTurn(tenant, "actor-a", "cancel", session, turn), "workspace_unavailable");
    }

    @Test
    void handoverMovesExecutionAuthorityAndReplaysTheOriginalReceipt() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        grant(tenant, "ws-a", "reader", false);
        ManagedAgentService enabled = boundServiceWithWorkingHarness();

        var input = List.of(new InputBlock("text", "go"));
        enabled.submitTurn(tenant, "actor-a", "before-handover", sessionId, input);
        assertRefused(() -> enabled.handoverSession(tenant, "actor-a", "transfer", sessionId, "operator2"),
                "turn_active");
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED' WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);
        jdbc.update("INSERT INTO ma_side_query (tenant_id, session_id, query_id, actor_id, actor_scope_ref,"
                + " kind, trigger_kind, state, source_json, private_history_json, model_config_digest,"
                + " processing_version, read_deadline_at, deadline_at, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'handover-query', 'actor-a', ?, 'btw', 'manual', 'preparing', '{}', '[]',"
                + " 'digest', '1', 100000, 100000, 1, 1)", tenant, sessionId,
                sessionId.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertRefused(() -> enabled.handoverSession(tenant, "actor-a", "transfer", sessionId, "operator2"),
                "session_context_busy");
        jdbc.update("UPDATE ma_side_query SET state = 'completed' WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);

        assertRefused(() -> enabled.handoverSession(tenant, "operator2", "transfer", sessionId, "operator2"),
                "session_operation_forbidden");
        assertRefused(() -> enabled.handoverSession(tenant, "actor-a", "transfer", sessionId, "reader"),
                "handover_recipient_forbidden");
        mvc.perform(post("/v1/agents/sessions/{sessionId}/handover", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "transfer")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"recipient_actor_id\":\"operator2\"}"))
                .andExpect(status().isNoContent());
        assertThat(registry.isSessionOwner(tenant, "operator2", sessionId)).isTrue();
        assertThat(jdbc.queryForObject("SELECT creator_actor_key FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, sessionId)).isEqualTo("actor-a");

        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ?"
                + " AND workspace_id = 'ws-a' AND actor_id = 'actor-a'", tenant);
        enabled.handoverSession(tenant, "actor-a", "transfer", sessionId, "operator2");
        var auditRows = jdbc.queryForList("SELECT result_json FROM ma_request_receipt WHERE tenant_id = ?"
                + " AND session_id = ? AND operation = 'HANDOVER_SESSION'", String.class, tenant, sessionId);
        assertThat(auditRows).hasSize(1);
        assertThat(mapper.readTree(auditRows.getFirst())).isEqualTo(mapper.readTree("""
                {"type":"session.ownership.changed","previousOwnerActorId":"actor-a","recipientActorId":"operator2"}
                """));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ?"
                + " AND session_id = ? AND event_type = 'session.ownership.changed'",
                Long.class, tenant, sessionId)).isZero();
        assertRefused(() -> enabled.handoverSession(tenant, "actor-a", "transfer", sessionId, "reader"),
                "idempotency_conflict");
        assertRefused(() -> enabled.handoverSession(tenant, "actor-a", "another-transfer", sessionId, "operator2"),
                "session_operation_forbidden");

        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = 'ws-a' AND actor_id = 'actor-a'",
                tenant);
        assertRefused(() -> enabled.handoverSession(tenant, "actor-a", "transfer", sessionId, "operator2"),
                "session_not_found");

        var execution = new com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore(jdbc, transactionManager);
        execution.authorizePassiveAttachment(store.requireSession(tenant, sessionId));
        assertThat(enabled.renameSession(tenant, "operator2", "rename-after-handover", sessionId, "Transferred")
                .replayed()).isFalse();
        var turn = enabled.submitTurn(tenant, "operator2", "after-handover", sessionId, input);
        assertThat(turn.replayed()).isFalse();
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ?"
                + " AND workspace_id = 'ws-a' AND actor_id = 'operator2'", tenant);
        grant(tenant, "ws-a", "operator3", true);
        assertThat(store.hasExecutionRegistryFacts(tenant, sessionId)).isFalse();
        assertRefused(() -> enabled.submitTurn(tenant, "operator3", "owner-revoked", sessionId, input),
                "workspace_unavailable");
        assertThatThrownBy(() -> execution.authorizePassiveAttachment(store.requireSession(tenant, sessionId)))
                .isInstanceOf(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class);
        assertThat(enabled.cancelTurn(tenant, "operator3", "cancel-after-revocation", sessionId, turn.turnId())
                .turnId()).isEqualTo(turn.turnId());
    }

    @Test
    void handoverTransfersReadyWorktreeCleanupAuthority() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        persistWorktree(tenant, session, "READY");
        var original = JdbcSessionWorktreeStore.find(jdbc, tenant, session);

        service.handoverSession(tenant, "actor-a", "transfer", session, "operator2");
        service.handoverSession(tenant, "actor-a", "transfer", session, "operator2");

        var transferred = worktreeStore.get(tenant, "operator2", "ws-a", original.worktreeId(), true);
        assertThat(transferred.actor()).isEqualTo("operator2");
        assertThat(transferred.revision()).isEqualTo(original.revision() + 1);
        assertThat(transferred.plan()).isEqualTo(original.plan());
        assertThat(transferred.operationId()).isEqualTo(original.operationId());
        assertRefused(() -> worktreeStore.cleanup(tenant, "operator2", "ws-a", original.worktreeId(), "cleanup"),
                "worktree_session_active");

        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?", tenant, session);
        assertRefused(() -> worktreeStore.cleanup(tenant, "actor-a", "ws-a", original.worktreeId(), "cleanup"),
                "worktree_not_found");
        assertThat(worktreeStore.cleanup(tenant, "operator2", "ws-a", original.worktreeId(), "cleanup").state())
                .isEqualTo("REMOVING");
    }

    @ParameterizedTest
    @ValueSource(strings = {"PREPARING", "REMOVING", "FAILED", "BLOCKED"})
    void handoverRefusesWorktreeThatIsNotReady(String state) throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        persistWorktree(tenant, session, state);

        assertHandoverRefusedWithoutMutation(tenant, session, "session_context_busy");
        var worktree = JdbcSessionWorktreeStore.find(jdbc, tenant, session);
        assertThat(worktree.actor()).isEqualTo("actor-a");
        assertThat(worktree.state()).isEqualTo(state);
        assertThat(worktree.revision()).isEqualTo(1);
    }

    @Test
    void turnStoreRefusesWhenTheHandoverRecipientLosesExecutionAuthority() {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        grant(tenant, "ws-a", "operator3", true);
        service.handoverSession(tenant, "actor-a", "transfer", session, "operator2");
        assertThat(store.hasExecutionRegistryFacts(tenant, session)).isTrue();

        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var enabled = VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {},
                registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var tx = new TransactionTemplate(transactionManager);
        assertRefused(() -> tx.executeWithoutResult(status -> {
            jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ?"
                    + " AND workspace_id = 'ws-a' AND actor_id = 'operator2'", tenant);
            enabled.insertTurnCommand(tenant, "SUBMIT_TURN", "after-demotion", "digest", session,
                    List.of(Map.of("type", "text", "text", "go")), "digest", "operator3");
        }), "workspace_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isZero();
    }

    @Test
    void recordedCreatorCanTransferLegacySessionAndNewOwnerCanRepeatToSelf() {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        jdbc.update("UPDATE ma_session SET owner_actor_key = NULL WHERE tenant_id = ? AND session_id = ?", tenant, session);

        assertRefused(() -> service.handoverSession(tenant, "operator2", "key", session, "operator2"),
                "session_operation_forbidden");
        service.handoverSession(tenant, "actor-a", "key", session, "operator2");
        long transferredVersion = store.requireSession(tenant, session).version();
        service.handoverSession(tenant, "operator2", "key", session, "operator2");
        service.handoverSession(tenant, "operator2", "key", session, "operator2");

        assertThat(registry.isSessionOwner(tenant, "operator2", session)).isTrue();
        assertThat(registry.createdSession(tenant, "actor-a", session)).isTrue();
        assertThat(store.requireSession(tenant, session).version()).isEqualTo(transferredVersion);
        assertThat(jdbc.queryForList("SELECT actor_id FROM ma_request_receipt WHERE tenant_id = ?"
                + " AND session_id = ? AND operation = 'HANDOVER_SESSION' AND result_json IS NOT NULL",
                String.class, tenant, session)).containsExactly("actor-a");
        assertRefused(() -> store.beginWorkspaceClose(tenant, session, "actor-a", "old-owner", "close",
                "close-digest", true), "session_operation_forbidden");
        assertThat(store.beginWorkspaceClose(tenant, session, "operator2", "new-owner", "close", "close-digest", true)
                .operation().kind().name()).isEqualTo("CLOSE");
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void refusesUnattributedSessionsWithoutCreatingAReceipt(boolean bound) throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = bound ? boundSession(tenant)
                : store.insertSessionCommand(tenant, "CREATE_SESSION", "legacy-create", "legacy-digest",
                        "qwen-code", null, null, List.of(), null).sessionId();
        if (bound) {
            com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
            grant(tenant, "ws-a", "operator2", true);
        }
        jdbc.update("UPDATE ma_session SET owner_actor_key = NULL, creator_actor_key = NULL"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, session);

        mvc.perform(post("/v1/agents/sessions/{sessionId}/handover", session)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "cannot-claim")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"recipient_actor_id\":\"operator2\"}"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("owner_unattributable"));
        assertThat(jdbc.queryForObject("SELECT owner_actor_key FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isNull();
        assertThat(jdbc.queryForList("SELECT receipt_key FROM ma_request_receipt WHERE tenant_id = ?"
                + " AND session_id = ? AND operation = 'HANDOVER_SESSION'", String.class, tenant, session)).isEmpty();
    }

    @ParameterizedTest
    @ValueSource(strings = {"{}", "{\"recipient_actor_id\":\" \"}"})
    void handoverValidatesTheRecipientBody(String body) throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        mvc.perform(post("/v1/agents/sessions/{sessionId}/handover", session)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "malformed")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isBadRequest());
        assertThat(registry.isSessionOwner(tenant, "actor-a", session)).isTrue();
    }

    @Test
    void handoverDoesNotResolveSessionsOrRecipientsAcrossTenants() {
        String tenant = UUID.randomUUID().toString();
        String other = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        boundSession(other);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(other, "ws-a", "operator2", true);

        assertRefused(() -> service.handoverSession(other, "actor-a", "key", session, "operator2"),
                "session_not_found");
        assertRefused(() -> service.handoverSession(tenant, "actor-a", "key", session, "operator2"),
                "handover_recipient_forbidden");
        register(tenant, "ws-b", "storage-b");
        grant(tenant, "ws-b", "operator2", true);
        assertHandoverRefusedWithoutMutation(tenant, session, "handover_recipient_forbidden");
    }

    @ParameterizedTest
    @CsvSource({
        "approval, turn_active",
        "child-run, session_context_busy",
        "pending-command, session_context_busy",
        "operation, session_context_busy",
        "queued-input, session_context_busy",
        "turn-recovery, session_context_busy",
        "retained-runtime, session_context_busy"
    })
    void handoverRefusesUnsettledWork(String state, String expectedCode) {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);

        switch (state) {
            case "approval" -> jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,domain,record_id,"
                    + "revision,gmt_create,record_kind,state,action_id,action_version,options_json)"
                    + " VALUES (?,?,'action','approval',1,1,'ACTION','requested','approval',1,?)",
                    tenant, session, "{\"expiresAt\":" + (System.currentTimeMillis() + 100_000) + "}");
            case "child-run" -> jdbc.update("INSERT INTO ma_session_record"
                    + " (tenant_id, session_id, domain, record_id, revision, gmt_create, record_kind, workspace_id, record_resource_id)"
                    + " VALUES (?, ?, 'child_run', 'unfinished', 1, 1, 'DOMAIN', 'ws-a', 'child-ref')", tenant, session);
            case "pending-command" -> {
                ManagedAgentProperties settings = new ManagedAgentProperties();
                settings.getHarness().setWorkspaceFilesEnabled(true);
                var enabled = VerificationFixtures.managedAgentStore(jdbc, mapper, Clock.systemUTC(), ignored -> {},
                        registry, settings, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
                new TransactionTemplate(transactionManager).executeWithoutResult(status ->
                        enabled.beginSessionMutation(tenant, "RENAME_SESSION", "pending",
                                "digest", session, SessionMutationKind.RENAME, "actor-a"));
            }
            case "operation" -> LegacyCwdOperations.seed(jdbc, store, tenant, session, "actor-a", "actor-digest",
                    "pending-cwd", "digest", "child", 1);
            case "queued-input" -> jdbc.update("INSERT INTO ma_user_message (tenant_id,session_id,message_id,"
                    + "sequence_number,revision,actor_id,input_json,state)"
                    + " VALUES (?,?,'queued-input',1,1,'actor-a','[]','queued')", tenant, session);
            case "turn-recovery" -> jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,"
                    + "input_json,payload_digest,status,gmt_create,gmt_modified)"
                    + " VALUES (?,?,'recovery-turn','recovery-prompt','[]','digest','RECOVERY_BLOCKED',1,1)",
                    tenant, session);
            case "retained-runtime" -> jdbc.update("INSERT INTO ma_runtime_session (scope_id,runtime_session_id,"
                    + "tenant_id,workspace_id,workspace_generation,canonical_cwd,capability_digest,isolation_class,"
                    + "harness_session_id,turn_kind,binding_id,runtime_generation,session_state,record_version,last_active_at)"
                    + " VALUES (?,'retained',?,'ws-a',1,'/tmp/retained','digest','session',?,"
                    + "'bootstrap','binding',1,'READY',0,1)", "d".repeat(64), tenant, session);
            default -> throw new AssertionError("Unrecognized handover fixture " + state);
        }

        assertHandoverRefusedWithoutMutation(tenant, session, expectedCode);
    }

    @ParameterizedTest
    @CsvSource({
        "ACTIVE, READY, false",
        "SEALED, RECOVERY_BLOCKED, false",
        "SEALED, READY, true"
    })
    void handoverRequiresSealedReadyJournal(String state, String recoveryStatus, boolean allowed) {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id, harness_session_id,"
                + " head_kind, state, recovery_status, writer_generation, journal_revision, committed_sequence,"
                + " activation_epoch, gmt_create, gmt_modified)"
                + " VALUES (?, 'ws-a', ?, ?, 'MANAGED_SESSION', ?, ?, 1, 0, 0, 0, 1, 1)",
                tenant, session, session, state, recoveryStatus);

        if (allowed) {
            service.handoverSession(tenant, "actor-a", "transfer", session, "operator2");
            assertThat(registry.isSessionOwner(tenant, "operator2", session)).isTrue();
        } else {
            assertHandoverRefusedWithoutMutation(tenant, session, "session_context_busy");
        }
    }

    @Test
    void handoverRefusesPinnedUserInstructionsButAllowsSameOwnerReplay() {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        sessionStore.publishSessionInstructions(tenant, "ws-a", session,
                InstructionTexts.USER_KIND, "Keep this instruction pinned.");

        assertHandoverRefusedWithoutMutation(tenant, session, "handover_unsupported");
        service.handoverSession(tenant, "actor-a", "same-owner", session, "actor-a");
        service.handoverSession(tenant, "actor-a", "same-owner", session, "actor-a");
        assertThat(registry.isSessionOwner(tenant, "actor-a", session)).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id = ?"
                + " AND session_id = ? AND operation = 'HANDOVER_SESSION'", Integer.class, tenant, session)).isEqualTo(1);
    }

    @Test
    void handoverPreservesWorkspaceInstructionsAndRequiresCurrentOwnerForAutomationClaims() {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        var pinned = sessionStore.publishSessionInstructions(tenant, "ws-a", session,
                InstructionTexts.WORKSPACE_KIND, "Shared workspace instructions.");
        var ledger = new com.alibaba.qwen.code.managedagent.persistence.JdbcAutomationLedgerStore(jdbc);
        var former = new com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.CommandRow(
                tenant, "former", "actor-a", "digest", "schedule", "");
        assertThat(ledger.claimCommand(session, former, 1)).isTrue();
        assertThat(ledger.claimCommand(session, former, System.currentTimeMillis())).isFalse();
        assertHandoverRefusedWithoutMutation(tenant, session, "session_context_busy");
        jdbc.update("UPDATE ma_request_receipt SET gmt_modified = 1 WHERE tenant_id = ?"
                + " AND namespace = 'AUTOMATION' AND session_id = ?", tenant, session);

        service.handoverSession(tenant, "actor-a", "transfer", session, "operator2");
        assertThat(ledger.findCommand(tenant, "former")).contains(former);
        var late = mapper.createObjectNode().put("scheduleId", "schedule");
        assertRefused(() -> new TransactionTemplate(transactionManager).executeWithoutResult(status ->
                ledger.projectSchedule(tenant, "ws-a", session, 1, late, 3)), "session_operation_forbidden");
        assertThat(jdbc.queryForObject("SELECT resource_id FROM ma_resource WHERE tenant_id = ?"
                        + " AND session_id = ? AND kind = ?", String.class, tenant, session, InstructionTexts.WORKSPACE_KIND))
                .isEqualTo(pinned.resourceId());
        assertRefused(() -> ledger.claimCommand(session, former, 2), "session_operation_forbidden");
        var recipient = new com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.CommandRow(
                tenant, "recipient", "operator2", "digest", "schedule", "");
        assertThat(ledger.claimCommand(session, recipient, 2)).isTrue();
    }

    @Test
    void handoverRefusesWhileWorkspaceStorageIsFenced() {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        jdbc.update("UPDATE ma_storage SET fence_operation_id = ? WHERE tenant_id = ? AND storage_id = ?",
                "migration-fence", tenant, "storage-a");

        assertThatThrownBy(() -> service.handoverSession(tenant, "actor-a", "transfer", session, "operator2"))
                .isInstanceOf(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class)
                .hasMessage("Workspace execution authority is unavailable.");
        assertNoHandoverMutation(tenant, session);
    }

    @ParameterizedTest
    @CsvSource({
        "unbound, handover_unsupported",
        "archived, session_state_conflict",
        "memory, handover_unsupported",
        "mcp-settings, handover_unsupported",
        "private, handover_unsupported",
        "shell, handover_unsupported",
        "mcp, handover_unsupported",
        "child, handover_unsupported",
        "parent, handover_unsupported",
        "other-agent, handover_unsupported",
        "external-storage, handover_unsupported",
        "scheduled, handover_unsupported",
        "draining-workspace, handover_unsupported",
        "stale-workspace, handover_unsupported",
        "child-workspace, handover_unsupported"
    })
    void handoverRefusesOutOfScopeSessions(String shape, String expectedCode) {
        String tenant = UUID.randomUUID().toString();
        if ("unbound".equals(shape)) {
            String session = store.insertSessionCommand(tenant, "CREATE_SESSION", "legacy-create", "legacy-digest",
                    "qwen-code", null, null, List.of(), null).sessionId();
            jdbc.update("UPDATE ma_session SET creator_actor_key = 'actor-a', owner_actor_key = NULL"
                    + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
            assertHandoverRefusedWithoutMutation(tenant, session, expectedCode);
            return;
        }

        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);

        switch (shape) {
            case "archived" -> jdbc.update("UPDATE ma_session SET status = 'ARCHIVED' WHERE tenant_id = ? AND session_id = ?",
                    tenant, session);
            case "other-agent" -> jdbc.update("UPDATE ma_session SET agent_id = 'custom-agent'"
                    + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
            case "external-storage" -> jdbc.update("UPDATE ma_storage SET storage_kind = 'EXTERNAL'"
                    + " WHERE tenant_id = ? AND storage_id = 'storage-a'", tenant);
            case "scheduled" -> jdbc.update("INSERT INTO ma_schedule (tenant_id, schedule_id, session_id, workspace_id,"
                    + "actor_id, record_revision, definition_revision, definition_digest, goal, cron, timezone,"
                    + "session_mode, overlap, catch_up, is_enabled, state, armed_at, gmt_create, gmt_modified)"
                    + " VALUES (?, 'handover-schedule', ?, 'ws-a', 'actor-a', 1, 1, ?, 'probe', '0 2 * * *', 'UTC',"
                    + " 'persistent', 'skip', 'none', FALSE, 'live', 1, 1, 1)", tenant, session, "0".repeat(64));
            case "draining-workspace" -> jdbc.update("UPDATE ma_workspace SET state = 'DRAINING'"
                    + " WHERE tenant_id = ? AND workspace_id = 'ws-a'", tenant);
            case "stale-workspace" -> jdbc.update("UPDATE ma_workspace SET workspace_generation = workspace_generation + 1"
                    + " WHERE tenant_id = ? AND workspace_id = 'ws-a'", tenant);
            case "child-workspace" -> {
                register(tenant, "ws-parent", "storage-a", WorkspaceExecutionProfile.CONFIG_REF,
                        WorkspaceExecutionProfile.POLICY_REF);
                grant(tenant, "ws-parent", "actor-a", true);
                jdbc.update("UPDATE ma_workspace SET workspace_kind = 'CHILD_GIT', parent_workspace_id = 'ws-parent',"
                        + " is_default = FALSE WHERE tenant_id = ? AND workspace_id = 'ws-a'", tenant);
            }
            case "memory" -> jdbc.update("UPDATE ma_session SET owner_only = TRUE, memory_store_id = 'personal'"
                    + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
            case "mcp-settings" -> installHandoverMcpSettings(tenant, session);
            case "private" -> jdbc.update("UPDATE ma_session SET owner_only = TRUE WHERE tenant_id = ? AND session_id = ?",
                    tenant, session);
            case "shell", "mcp" -> jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?",
                    "shell".equals(shape) ? WorkspaceToolProfiles.SHELL : WorkspaceToolProfiles.MCP, tenant, session);
            case "child", "parent" -> {
                String other = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant).actorId("actor-a").idempotencyKey("lineage-session").requestDigest("digest")
                        .agentId("qwen-code").selection(new WorkspaceSelection("ws-a", ".")).build()).sessionId();
                String parent = "child".equals(shape) ? other : session;
                String child = "child".equals(shape) ? session : other;
                jdbc.update("UPDATE ma_session SET parent_session_id = ?, root_session_id = ?,"
                        + " parent_child_run_id = 'child-run', child_depth = 1 WHERE tenant_id = ? AND session_id = ?",
                        parent, parent, tenant, child);
            }
            default -> throw new AssertionError("Unrecognized handover fixture " + shape);
        }

        assertHandoverRefusedWithoutMutation(tenant, session, expectedCode);
        if ("scheduled".equals(shape)) {
            jdbc.update("UPDATE ma_schedule SET state = 'retired' WHERE tenant_id = ? AND session_id = ?", tenant, session);
            jdbc.update("INSERT INTO ma_schedule_occurrence (tenant_id, schedule_id, occurrence_key, run_id,"
                    + " session_id, trigger_kind, outcome, definition_revision, fence, gmt_create, gmt_modified)"
                    + " VALUES (?, 'handover-schedule', 'slot', 'run', ?, 'schedule', 'firing', 1, 1, 1, 1)", tenant, session);
            assertHandoverRefusedWithoutMutation(tenant, session, "handover_unsupported");
            jdbc.update("UPDATE ma_schedule_occurrence SET outcome = 'skipped' WHERE tenant_id = ?", tenant);
            service.handoverSession(tenant, "actor-a", "after-retirement", session, "operator2");
            assertThat(registry.isSessionOwner(tenant, "operator2", session)).isTrue();
        }
    }

    private void installHandoverMcpSettings(String tenant, String session) {
        String operation = UUID.randomUUID().toString();
        String body = """
                {"kind":"hosted-mcp-settings","schemaVersion":1,"operationId":"%1$s","revision":1,
                 "previousRecordRef":null,"servers":[{"serverId":"docs","serverRevision":1,
                 "definitionDigest":"%2$s","state":"enabled"}],"command":{"operationId":"%1$s",
                 "actorKey":"%2$s","action":"add","serverId":"docs","expectedRevision":0,
                 "server":{"serverId":"docs","serverRevision":1,"definitionDigest":"%2$s"}}}
                """.formatted(operation, "a".repeat(64));
        byte[] bytes = body.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version,"
                + " byte_length, sha256, storage_kind, inline_bytes, state, gmt_create, last_verified_at)"
                + " VALUES (?, 'ws-a', ?, 'mcp', 'managed-config_install', 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', 1, 1)",
                tenant, session, bytes.length, org.apache.commons.codec.digest.DigestUtils.sha256Hex(bytes), bytes);
        jdbc.update("INSERT INTO ma_session_record (record_kind, tenant_id, workspace_id, session_id, domain,"
                + " record_id, revision, record_resource_id, gmt_create, settled_at, first_sequence)"
                + " VALUES ('DOMAIN', ?, 'ws-a', ?, 'config_install', 'hosted-mcp-settings', 1, 'mcp', 1, 1, 1)", tenant, session);
    }

    @Test
    void handoverPreservesTenantDefaultProvenanceAndLoadsRecipientInstructions() {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        var instructions = new com.alibaba.qwen.code.managedagent.persistence.ManagedInstructionStore(
                jdbc, registry, null);
        instructions.setWorkspace(tenant, "actor-a", "ws-a", null, "workspace");
        instructions.setDefaultUser(tenant, null, "tenant default");
        instructions.setUser(tenant, "operator2", null, "recipient");
        var pins = new com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionInstructions(
                jdbc, transactionManager, instructions, sessionStore);
        var before = pins.pin(tenant, session, "ws-a");
        assertThat(before.user().kind()).isEqualTo(InstructionTexts.USER_KIND);
        service.handoverSession(tenant, "actor-a", "transfer", session, "operator2");
        var after = pins.pin(tenant, session, "ws-a");
        assertThat(after.workspace()).isEqualTo(before.workspace());
        assertThat(after.user().resourceId()).isNotEqualTo(before.user().resourceId());
        assertThat(pins.pin(tenant, session, "ws-a")).isEqualTo(after);
        assertRefused(() -> service.handoverSession(tenant, "operator2", "return", session, "actor-a"),
                "handover_unsupported");
    }

    @Test
    void handoverIgnoresRemovedWorktrees() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        persistWorktree(tenant, session, "REMOVED");
        service.handoverSession(tenant, "actor-a", "transfer", session, "operator2");
        assertThat(registry.isSessionOwner(tenant, "operator2", session)).isTrue();
    }

    private void assertHandoverRefusedWithoutMutation(String tenant, String session, String code) {
        assertRefused(() -> service.handoverSession(tenant, "actor-a", "transfer", session, "operator2"), code);
        assertNoHandoverMutation(tenant, session);
    }

    private void assertNoHandoverMutation(String tenant, String session) {
        assertThat(registry.isSessionOwner(tenant, "actor-a", session)).isTrue();
        assertThat(jdbc.queryForObject("SELECT execution_actor_key FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isNull();
        assertThat(jdbc.queryForList("SELECT receipt_key FROM ma_request_receipt WHERE tenant_id = ?"
                + " AND session_id = ? AND operation = 'HANDOVER_SESSION'", String.class, tenant, session)).isEmpty();
    }

    @Test
    void concurrentHandoverRequestsOnlyTransferOnce() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, "storage-a");
        grant(tenant, "ws-a", "operator2", true);
        grant(tenant, "ws-a", "operator3", true);
        var barrier = new CyclicBarrier(2);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var first = executor.submit(() -> {
                barrier.await(10, TimeUnit.SECONDS);
                return catchThrowable(() -> service.handoverSession(tenant, "actor-a", "first", session, "operator2"));
            });
            var second = executor.submit(() -> {
                barrier.await(10, TimeUnit.SECONDS);
                return catchThrowable(() -> service.handoverSession(tenant, "actor-a", "second", session, "operator3"));
            });
            Throwable firstResult = first.get(15, TimeUnit.SECONDS);
            Throwable secondResult = second.get(15, TimeUnit.SECONDS);
            Throwable refusal = firstResult == null ? secondResult : firstResult;
            assertThat(firstResult == null ^ secondResult == null).isTrue();
            assertThat(refusal).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("session_operation_forbidden"));
            assertThat(registry.isSessionOwner(tenant, firstResult == null ? "operator2" : "operator3", session)).isTrue();
        }
    }

    // The widening and its creator-keyed limit in one witness: while the
    // creator keeps OPERATOR, a second operator submits; once only the
    // creator drops, submit and rename meet the family's domain 409 — and
    // cancel, exempt from the facts, still aborts that live Turn.
    @Test
    void aSecondOperatorSubmitsUntilTheCreatorsFactsFail() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        grant(tenant, "ws-a", "operator2", true);
        ManagedAgentService service = boundServiceWithWorkingHarness();
        List<InputBlock> input = List.of(new InputBlock("text", "go"));

        CommandAdmission admitted = service.submitTurn(tenant, "operator2",
                "submit-1", sessionId, input);
        assertThat(admitted.replayed()).isFalse();
        assertThat(service.getWebShellSession(tenant, "operator2", sessionId)
                .capabilities().workspaceTurns()).isTrue();

        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                + " WHERE tenant_id = ? AND workspace_id = 'ws-a'"
                + " AND actor_id = ?", tenant,
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertThat(service.getWebShellSession(tenant, "operator2", sessionId)
                .capabilities().workspaceTurns()).isFalse();
        assertRefused(() -> service.submitTurn(tenant, "operator2",
                "submit-2", sessionId, input), "workspace_unavailable");
        assertRefused(() -> service.renameSession(tenant, "operator2",
                "rename-1", sessionId, "still other title"),
                "workspace_unavailable");
        // Cancel is the exception that needs no facts: admission reaches
        // the Turn lookup for the operator even after the creator falls.
        assertRefused(() -> service.cancelTurn(tenant, "operator2",
                "cancel-1", sessionId, "turn_missing"), "turn_not_found");
    }

    @Test
    void compressionCapabilityRequiresTheOperatorAndFrozenFacts() {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        grant(tenant, "ws-a", "operator2", true);
        grant(tenant, "ws-a", "reader", false);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsContextCompression()).thenReturn(true);
        var enabled = boundServiceWith(harness);
        org.springframework.test.util.ReflectionTestUtils.setField(enabled, "runtimeWarmer",
                mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class));
        var summary = enabled.getWebShellSession(tenant, "operator2", session);
        assertThat(summary.capabilities().cwdChange()).isFalse();
        assertThat(summary.capabilities().contextCompression()).isTrue();
        assertThat(summary.compactionRevision()).isZero();
        assertThat(enabled.getWebShellSession(tenant, "reader", session).capabilities().contextCompression()).isFalse();
        jdbc.update("UPDATE ma_workspace_access SET role='READER' WHERE tenant_id=? AND actor_id=?", tenant,
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertThat(enabled.getWebShellSession(tenant, "operator2", session).capabilities().contextCompression()).isFalse();
    }

    @Test
    void renameCapabilityUsesTheRoleAndFrozenFactsIndependentlyOfTurnApprovalSupport() {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        grant(tenant, "ws-a", "operator2", true);
        grant(tenant, "ws-a", "reader", false);
        ManagedAgentService enabled = boundServiceWithWorkingHarness();
        assertThat(enabled.getWebShellSession(tenant, "operator2", session).capabilities().rename()).isTrue();
        assertThat(enabled.getWebShellSession(tenant, "reader", session).capabilities().rename()).isFalse();

        jdbc.update("UPDATE ma_session SET selected_approval_mode='default', approval_revision=1"
                + " WHERE tenant_id=? AND session_id=?", tenant, session);
        var summary = enabled.getWebShellSession(tenant, "operator2", session);
        assertThat(summary.capabilities().workspaceTurns()).isFalse();
        assertThat(summary.capabilities().rename()).isTrue();

        jdbc.update("UPDATE ma_workspace_access SET role='READER' WHERE tenant_id=? AND actor_id=?", tenant,
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertThat(enabled.getWebShellSession(tenant, "operator2", session).capabilities().rename()).isFalse();
    }

    @ParameterizedTest
    @ValueSource(strings = {"workspace_generation=workspace_generation+1", "storage_id='replacement'", "state='DRAINING'"})
    void renameCapabilityRefusesAChangedWorkspaceBinding(String changedFact) {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        ManagedAgentService enabled = boundServiceWithWorkingHarness();
        assertThat(enabled.getWebShellSession(tenant, "actor-a", session).capabilities().rename()).isTrue();
        jdbc.update("UPDATE ma_workspace SET " + changedFact + " WHERE tenant_id=?", tenant);
        assertThat(enabled.getWebShellSession(tenant, "actor-a", session).capabilities().rename()).isFalse();
    }

    @ParameterizedTest
    @CsvSource({"false,true,true", "true,false,true", "true,true,false", "true,true,true"})
    void renameCapabilityRequiresAvailableFencedTitlesAndWorkspaceFiles(boolean available,
            boolean fencedTitles, boolean workspaceFiles) {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(available);
        when(harness.supportsFencedTitles()).thenReturn(fencedTitles);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(workspaceFiles);
        var enabled = boundServiceWith(harness);
        assertThat(enabled.getWebShellSession(tenant, "actor-a", session).capabilities().rename())
                .isEqualTo(available && fencedTitles && workspaceFiles);
    }

    @Test
    void cancellationNeedsOnlyTheRoleWhileNewWorkNeedsTheFacts() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        grant(tenant, "ws-a", "actor-b", true);
        ManagedAgentService enabled = boundService(true);
        ManagedAgentService optedOut = boundService(false);
        assertThat(enabled.getWebShellSession(tenant, "actor-a", sessionId)
                .capabilities().workspaceTurns()).isTrue();
        // The opt-in clause: the same caller and Session without it.
        assertThat(optedOut.getWebShellSession(tenant, "actor-a", sessionId)
                .capabilities().workspaceTurns()).isFalse();

        // Only the creator drops; actor-b keeps OPERATOR and the Workspace
        // drains, so the Session's creator-keyed facts fail while the
        // second operator's own role is intact.
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                + " WHERE tenant_id = ? AND workspace_id = 'ws-a'"
                + " AND actor_id = ?", tenant,
                "actor-a".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING'"
                + " WHERE tenant_id = ?", tenant);
        assertThat(enabled.getWebShellSession(tenant, "actor-a", sessionId)
                .capabilities().workspaceTurns()).isFalse();
        assertThat(enabled.getWebShellSession(tenant, "actor-b", sessionId)
                .capabilities().workspaceTurns()).isFalse();
        // New work splits the readable-below-OPERATOR 403 from the
        // admitted-OPERATOR 409 domain refusal.
        assertRefused(() -> enabled.submitTurn(tenant, "actor-a", "submit",
                sessionId, List.of(new InputBlock("text", "go"))),
                "session_operation_forbidden");
        assertRefused(() -> enabled.submitTurn(tenant, "actor-b",
                "submit-b", sessionId, List.of(new InputBlock("text", "go"))),
                "workspace_unavailable");
        // Cancelling aborts work already running and needs role and shape
        // alone: the OPERATOR passes admission and meets the missing Turn.
        assertRefused(() -> enabled.cancelTurn(tenant, "actor-b", "cancel-b",
                sessionId, "turn_missing"), "turn_not_found");
        assertRefused(() -> enabled.cancelTurn(tenant, "actor-a", "cancel",
                sessionId, "turn_missing"), "session_operation_forbidden");
        assertRefused(() -> optedOut.cancelTurn(tenant, "actor-b",
                "cancel-off", sessionId, "turn_missing"),
                "workspace_unavailable");
    }

    @Test
    void cancelRefusesABoundSessionThatCanNoLongerExecute() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService service = boundServiceWithWorkingHarness();
        String turnId = service.submitTurn(tenant, "actor-a", "submit-1",
                sessionId, List.of(new InputBlock("text", "go"))).turnId();

        // Cancelling cites the admission shape, so closing the Session
        // restores the legacy refusal instead of writing a CANCEL command
        // for a Turn that can no longer run.
        jdbc.update("UPDATE ma_session SET status = 'CLOSED'"
                + " WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);
        assertRefused(() -> service.cancelTurn(tenant, "actor-a", "cancel-1",
                sessionId, turnId), "workspace_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                + " ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ?"
                + " AND operation = 'CANCEL_TURN'", Integer.class, tenant))
                .isZero();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void reRegistrationRefusesLaterWorkBeforeAnyCommandIsWritten(boolean storageOnly) {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService enabled = boundService(true);
        jdbc.update("UPDATE ma_workspace SET"
                + (storageOnly ? " storage_id = 'replacement-storage'"
                        : " workspace_generation = workspace_generation + 1")
                + " WHERE tenant_id = ?", tenant);

        assertThat(enabled.getWebShellSession(tenant, "actor-a", sessionId)
                .capabilities().workspaceTurns()).isFalse();
        assertRefused(() -> enabled.submitTurn(tenant, "actor-a", "submit",
                sessionId, List.of(new InputBlock("text", "go"))),
                "workspace_unavailable");
        assertRefused(() -> enabled.renameSession(tenant, "actor-a",
                "rename", sessionId, "Renamed"), "workspace_unavailable");
        // The rename was refused before its command was written, so no
        // PENDING command blocks a later operation.
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                + " ma_request_receipt WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ? AND"
                + " state = 'PENDING'", Integer.class, tenant))
                .isZero();
        assertRefused(() -> enabled.cancelTurn(tenant, "actor-a", "cancel",
                sessionId, "turn_missing"), "turn_not_found");
    }

    @Test
    void sameKeySubmitReplayRequiresWorkspaceReadAccess() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService service = boundServiceWithWorkingHarness();
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        CommandAdmission first = service.submitTurn(tenant, "actor-a",
                "submit-1", sessionId, input);
        assertThat(first.replayed()).isFalse();
        assertThat(first.turnId()).isNotBlank();

        assertRefused(() -> service.submitTurn(tenant, "actor-b",
                "submit-1", sessionId, input), "session_not_found");
    }

    @Test
    void sameKeyReplayStaysBehindTheRoleGate() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        grant(tenant, "ws-a", "actor-b", false);
        ManagedAgentService service = boundServiceWithWorkingHarness();
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        CommandAdmission first = service.submitTurn(tenant, "actor-a",
                "submit-1", sessionId, input);
        assertThat(first.replayed()).isFalse();
        service.renameSession(tenant, "actor-a", "rename-1", sessionId,
                "renamed title");

        // The submitter family's command replay is not actor-scoped, so the
        // role gate runs before any recorded key is honoured: a READER
        // retrying another caller's key with identical content is refused
        // 403, and the OPERATOR's own retry replays its recorded admission.
        assertRefused(() -> service.submitTurn(tenant, "actor-b",
                "submit-1", sessionId, input), "session_operation_forbidden");
        assertRefused(() -> service.submitTurn(tenant, "actor-b",
                "submit-1", sessionId,
                List.of(new InputBlock("text", "other"))),
                "session_operation_forbidden");
        assertRefused(() -> service.renameSession(tenant, "actor-b",
                "rename-1", sessionId, "renamed title"),
                "session_operation_forbidden");
        CommandAdmission replay = service.submitTurn(tenant, "actor-a",
                "submit-1", sessionId, input);
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.turnId()).isEqualTo(first.turnId());
    }

    @Test
    void sameKeySubmitReplaysTheRecordedAdmissionAfterReRegistration() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService service = boundServiceWithWorkingHarness();

        CommandAdmission first = service.submitTurn(tenant, "actor-a",
                "submit-1", sessionId,
                List.of(new InputBlock("text", "go")));
        assertThat(first.replayed()).isFalse();
        assertThat(first.turnId()).isNotBlank();

        // Re-registration flips the admission gate off; the recorded
        // admission must still answer the same-key retry — replay is a read
        // of the record, not a re-admission.
        jdbc.update("UPDATE ma_workspace SET"
                + " workspace_generation = workspace_generation + 1"
                + " WHERE tenant_id = ?", tenant);
        assertThat(service.getWebShellSession(tenant, "actor-a", sessionId)
                .capabilities().workspaceTurns()).isFalse();

        CommandAdmission second = service.submitTurn(tenant, "actor-a",
                "submit-1", sessionId,
                List.of(new InputBlock("text", "go")));
        assertThat(second.replayed()).isTrue();
        assertThat(second.turnId()).isEqualTo(first.turnId());
    }

    @Test
    void sameKeyRenameReplaysTheRecordedOutcomeAfterReRegistration() {
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService service = boundServiceWithWorkingHarness();

        var first = service.renameSession(tenant, "actor-a", "rename-1",
                sessionId, "renamed title");
        assertThat(first.replayed()).isFalse();
        assertThat(first.body().metadata())
                .containsEntry("title", "renamed title");

        jdbc.update("UPDATE ma_workspace SET"
                + " workspace_generation = workspace_generation + 1"
                + " WHERE tenant_id = ?", tenant);
        assertRefused(() -> service.renameSession(tenant, "actor-a",
                "rename-fresh", sessionId, "other"), "workspace_unavailable");

        var second = service.renameSession(tenant, "actor-a", "rename-1",
                sessionId, "renamed title");
        assertThat(second.replayed()).isTrue();
        assertThat(second.body().metadata())
                .containsEntry("title", "renamed title");
    }

    @Test
    void aRecordedWorkspaceCreateReplaysWhileWorkspaceFilesAreOff() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        var selection = new WorkspaceSelection("ws-a", ".");
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        // Workspace resolution runs inside the creation transaction.
        TransactionTemplate transaction = new TransactionTemplate(
                transactionManager);
        CommandAdmission first = transaction.execute(status ->
                workspaceFilesService(tenant, true).createWorkspaceSession(
                        tenant, "actor-a", "create-1", "qwen-code", null,
                        "a title", null, input, selection));
        assertThat(first.replayed()).isFalse();
        // The recorded create answers through a files outage; only a fresh
        // key meets the availability refusal.
        CommandAdmission replay = transaction.execute(status ->
                workspaceFilesService(tenant, false).createWorkspaceSession(
                        tenant, "actor-a", "create-1", "qwen-code", null,
                        "a title", null, input, selection));
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.sessionId()).isEqualTo(first.sessionId());
        assertRefused(() -> transaction.execute(status ->
                workspaceFilesService(tenant, false).createWorkspaceSession(
                        tenant, "actor-a", "create-2", "qwen-code", null,
                        "a title", null, input, selection)),
                "workspace_unavailable");
    }

    @Test
    void preparingWorktreesProjectTheirTargetWithoutAdmittingMoreInput() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        persistWorktree(tenant, session, "PREPARING");
        ManagedAgentService enabled = boundServiceWithWorkingHarness();
        var summary = enabled.getWebShellSession(tenant, "actor-a", session);
        assertThat(summary.workspace().state()).isEqualTo("changing");
        assertThat(summary.workspace().cwdRelative()).startsWith(".qwen-managed-worktrees/");
        assertThat(summary.worktree().state()).isEqualTo("preparing");
        assertThat(summary.capabilities().workspaceTurns()).isFalse();
        assertRefused(() -> enabled.submitTurn(tenant, "actor-a", "next", session,
                List.of(new InputBlock("text", "go"))), "worktree_preparing");
        mvc.perform(get("/v1/agents/sessions/{sessionId}", session).header(TenantContextFilter.HEADER, tenant).principal(actor(tenant, "actor-a")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.worktree.session_id").value(session))
                .andExpect(jsonPath("$.worktree.base_commit").value("a".repeat(40)))
                .andExpect(jsonPath("$.worktree.state").value("preparing"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"PREPARING", "FAILED", "BLOCKED", "REMOVING", "REMOVED"})
    void unreadyWorktreesAllowQueueManagementButKeepRuntimeActionsGated(String state) throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        grant(tenant, "ws-a", "operator2", true);
        grant(tenant, "ws-a", "reader", false);
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsFencedTitles()).thenReturn(true);
        when(harness.supportsUserMessageQueue()).thenReturn(true);
        var enabled = boundServiceWith(harness);
        var messages = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcManagedUserMessageStore(jdbc, mapper, new RequestDigests(), enabled));
        var transaction = new TransactionTemplate(transactionManager);
        var input = List.of(new InputBlock("text", "queued"));
        var first = transaction.execute(status -> messages.command(tenant, "actor-a", session, "seed",
                new JdbcManagedUserMessageStore.Command("submit", null, null, input))).messages().getFirst();
        persistWorktree(tenant, session, state);

        assertThat(transaction.execute(status -> messages.queryMessages(tenant, "operator2", session)).messages()).hasSize(1);
        var edited = transaction.execute(status -> messages.command(tenant, "operator2", session, "edit",
                new JdbcManagedUserMessageStore.Command("edit", first.id(), 1L, List.of(new InputBlock("text", "edited")))));
        assertThat(edited.messages().getFirst().revision()).isEqualTo(2);
        assertThat(edited.messages().getFirst().input().getFirst().get("text")).isEqualTo("edited");
        assertRefused(() -> transaction.execute(status -> messages.command(tenant, "operator2", session, "new",
                new JdbcManagedUserMessageStore.Command("submit", null, null, input))), "worktree_" + state.toLowerCase(java.util.Locale.ROOT));
        assertRefused(() -> transaction.execute(status -> messages.command(tenant, "operator2", session, "resume",
                new JdbcManagedUserMessageStore.Command("resume", null, null, null))), "worktree_" + state.toLowerCase(java.util.Locale.ROOT));
        assertThat(transaction.execute(status -> messages.command(tenant, "operator2", session, "withdraw",
                new JdbcManagedUserMessageStore.Command("withdraw", first.id(), 2L, null))).messages()).isEmpty();
        assertRefused(() -> enabled.submitTurn(tenant, "operator2", "submit", session, input),
                "worktree_" + state.toLowerCase(java.util.Locale.ROOT));
        assertRefused(() -> enabled.renameSession(tenant, "operator2", "rename", session, "renamed"),
                "worktree_" + state.toLowerCase(java.util.Locale.ROOT));
        assertThat(enabled.getWebShellSession(tenant, "operator2", session).capabilities().rename()).isFalse();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?", Integer.class, tenant, session)).isZero();
        verify(harness, never()).createOrLoad(org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.anyString(),
                org.mockito.ArgumentMatchers.anyBoolean(), org.mockito.ArgumentMatchers.anyBoolean());
        assertRefused(() -> enabled.authorizeUserMessages(tenant, "reader", session), "session_operation_forbidden");
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ?",
                tenant, "ws-a", "actor-a");
        assertRefused(() -> enabled.authorizeUserMessages(tenant, "operator2", session), "workspace_unavailable");
    }

    @Test
    void sessionPagesPreserveWorktreeGatingAndBlockInvalidReadyIdentities() throws Exception {
        for (String state : List.of("PREPARING", "FAILED", "READY")) {
            String tenant = UUID.randomUUID().toString();
            String session = boundSession(tenant);
            persistWorktree(tenant, session, state);
            var enabled = boundServiceWithWorkingHarness();
            var publicPage = enabled.listPublicSessions(tenant, "actor-a", null, 1).data();
            assertThat(publicPage).hasSize(1);
            String expected = "READY".equals(state) ? "blocked" : state.toLowerCase(java.util.Locale.ROOT);
            assertThat(publicPage.getFirst().worktree().sessionId()).isEqualTo(session);
            assertThat(publicPage.getFirst().worktree().state()).isEqualTo(expected);
            var page = enabled.listWebShellSessions(tenant, "actor-a", null, 1).data();
            assertThat(page).hasSize(1);
            assertThat(page.getFirst().worktree().state()).isEqualTo(expected);
            assertThat(page.getFirst().capabilities().workspaceTurns()).isFalse();
            if ("READY".equals(state)) {
                assertThat(jdbc.queryForObject("SELECT state FROM ma_session_worktree WHERE tenant_id = ? AND session_id = ?",
                        String.class, tenant, session)).isEqualTo("BLOCKED");
            }
        }
    }

    @Test
    void worktreePreparationGatesDispatchButPreservesCancellation() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        var enabled = boundServiceWithWorkingHarness();
        var admission = enabled.submitTurn(tenant, "actor-a", "initial", session, List.of(new InputBlock("text", "go")));
        persistWorktree(tenant, session, "PREPARING");
        assertThat(store.findDispatchable(1000))
                .noneMatch(target -> target.sessionId().equals(session));
        assertThat(store.claimTurn(tenant, session, admission.turnId(), "owner", Duration.ofSeconds(30))).isEmpty();

        enabled.cancelTurn(tenant, "actor-a", "cancel-initial", session, admission.turnId());
        assertThat(store.findDispatchable(1000))
                .anyMatch(target -> target.sessionId().equals(session));
        assertThat(store.claimTurn(tenant, session, admission.turnId(), "owner", Duration.ofSeconds(30))).isPresent();
        store.cancelBeforeAdmission(tenant, session, admission.turnId(), "owner");
        assertThat(store.findTurn(tenant, session, admission.turnId()).orElseThrow().status()).isEqualTo("CANCELLED");
    }

    @Test
    @Transactional("managedAgentTransactionManager")
    void failedAndBlockedWorktreesStillAllowCancellation() throws Exception {
        for (String state : List.of("FAILED", "BLOCKED")) {
            String tenant = UUID.randomUUID().toString();
            String session = boundSession(tenant);
            var enabled = boundServiceWithWorkingHarness();
            var admission = enabled.submitTurn(tenant, "actor-a", "initial", session, List.of(new InputBlock("text", "go")));
            persistWorktree(tenant, session, state);
            enabled.cancelTurn(tenant, "actor-a", "cancel-initial", session, admission.turnId());
            assertThat(store.findTurn(tenant, session, admission.turnId()).orElseThrow().status()).isEqualTo("CANCELLING");
        }
    }

    @Test
    void failedWorktreePreparationSettlesInitialInputOnce() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String session = boundSession(tenant);
        var admission = boundServiceWithWorkingHarness().submitTurn(tenant, "actor-a", "initial", session,
                List.of(new InputBlock("text", "go")));
        persistWorktree(tenant, session, "FAILED");
        store.failWorktreeInitialTurns(tenant, session, "worktree_prepare_failed");
        store.failWorktreeInitialTurns(tenant, session, "worktree_prepare_failed");
        assertThat(store.findTurn(tenant, session, admission.turnId()).orElseThrow().status()).isEqualTo("FAILED");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                + " AND event_type = 'turn.failed'", Integer.class, tenant, session)).isEqualTo(1);
    }

    private void persistWorktree(String tenant, String session, String state) throws Exception {
        String id = UUID.randomUUID().toString().replace("-", "");
        String cwd = ".qwen-managed-worktrees/" + id;
        var binding = store.requireSession(tenant, session).workspace();
        var plan = new JdbcSessionWorktreeStore.Plan(tenant, "ws-a", 1, "storage-a", ".",
                binding.getContextConfigRef(), 1, "/workspace", "root-identity", ".", ".",
                "/workspace/.git", "common-identity", "main", "a".repeat(40), id, cwd, cwd, "qwen/" + id);
        jdbc.update("UPDATE ma_session SET cwd_relative = ? WHERE tenant_id = ? AND session_id = ?", cwd, tenant, session);
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind, tenant_id,"
                + " session_id, target_kind, target_id, request_digest, request_json, state, phase, gmt_create, gmt_modified)"
                + " VALUES (?, 'TENANT', ?, ?, 'SESSION_WORKTREE', ?, ?, 'SESSION', ?, 'digest', '{}', ?, ?, 1, 1)",
                ManagedIdentityRefs.tenantOperationRef("SESSION_WORKTREE", tenant, id), tenant, id, tenant, session,
                session, state, state);
        jdbc.update("INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id, physical_id,"
                + " worktree_id, owner_actor_key, state, revision, plan_json, operation_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'ws-a', 'storage-a', ?, ?, ?, ?, 1, ?, ?, 1, 1)", tenant, session,
                com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.key(tenant, "storage-a"),
                id, "actor-a", state, mapper.writeValueAsString(plan), id);
    }

    private ManagedAgentService workspaceFilesService(String tenant,
            boolean workspaceFiles) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(workspaceFiles);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant,
                        "storage-a", "/workspace")));
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        return new ManagedAgentService(gated, new RequestDigests(), null,
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return workspaceFiles;
                    }
                }, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    private ManagedAgentService boundServiceWithWorkingHarness() {
        return boundServiceWith(new UnavailableHarnessConnector() {
            @Override
            public boolean isAvailable() {
                return true;
            }

            @Override
            public boolean isWorkspaceFilesAvailable() {
                return true;
            }

            @Override
            public Attachment createOrLoad(String tenantId, String sessionId,
                    boolean loadExisting) {
                return new Attachment("boot");
            }

            @Override
            public boolean supportsFencedTitles() {
                return true;
            }

            @Override
            public void rename(String tenantId, String sessionId,
                    String title) {
            }
        });
    }

    private ManagedAgentService boundServiceWith(HarnessConnector harness) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        HarnessCoordinator noopCoordinator = new HarnessCoordinator(null,
                null, null, null, null, Clock.systemUTC(),
                new ManagedAgentProperties()) {
            @Override
            public void dispatch(String tenantId, String sessionId,
                    String turnId) {
            }

            @Override
            public void cancel(String tenantId, String sessionId,
                    String turnId) {
            }
        };
        return new ManagedAgentService(gated, new RequestDigests(),
                noopCoordinator, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    private String boundSession(String tenant) {
        register(tenant, "ws-a", "storage-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, "ws-a", "actor-a", true);
        return store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("create")
                .requestDigest("sha256:" + "a".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build())
                .sessionId();
    }

    private ManagedAgentService boundService(boolean workspaceFiles) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(workspaceFiles);
        ManagedAgentStore gated = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper,
                Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        return new ManagedAgentService(gated, new RequestDigests(), null,
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        return workspaceFiles;
                    }
                }, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    private static void assertRefused(ThrowingCallable call, String code) {
        assertThatThrownBy(call).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }

    private void assertCreateError(String tenant, WorkspaceSelection selection,
            String expected) {
        assertThatThrownBy(() -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("key")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(selection)
                .build())).isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo(expected));
    }

    @Test
    void rejectsIncompleteBindingsAndIdentifiesDescriptorDrift() {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "storage-a");
        grant(tenant, "ws-a", "actor-a", true);
        String session = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId("actor-a")
                .idempotencyKey("key")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws-a", "."))
                .build()).sessionId();
        for (String column : List.of("workspace_generation", "context_revision")) {
            assertThatThrownBy(() -> jdbc.update("UPDATE ma_session SET "
                    + column + " = NULL WHERE session_id = ?", session))
                    .isInstanceOf(DataIntegrityViolationException.class);
        }
        jdbc.update("UPDATE ma_session SET workspace_config_ref = 'changed'"
                + " WHERE session_id = ?", session);
        try {
            assertThatThrownBy(() -> store.requireSession(tenant, session))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining(session).hasMessageContaining(tenant);
        } finally {
            jdbc.update("UPDATE ma_session SET workspace_config_ref = 'config-ws-a'"
                    + " WHERE session_id = ?", session);
        }
    }

    @Test
    void invalidRegistryDataIsReportedAsServerFailure() throws Exception {
        String tenant = UUID.randomUUID().toString();
        register(tenant, "ws-a", "invalid storage");
        grant(tenant, "ws-a", "actor-a", true);
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "bad-registry")
                        .principal(actor(tenant, "actor-a"))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"agent_id":"qwen-code",
                                 "workspace":{"workspace_id":"ws-a"}}
                                """))
                .andExpect(status().isInternalServerError())
                .andExpect(jsonPath("$.error.code").value("internal_error"));
    }

    private void fenceStorage(String tenant, String storageId) {
        jdbc.update("INSERT INTO ma_storage"
                        + " (tenant_id,storage_id,fence_operation_id)"
                        + " VALUES (?,?,?)",
                tenant, storageId, UUID.randomUUID().toString());
    }

    private void setDefaultWorkspace(String tenant, String workspaceId) {
        new TransactionTemplate(transactionManager).executeWithoutResult(status -> {
            jdbc.update("UPDATE ma_workspace SET is_default = FALSE WHERE tenant_id = ?", tenant);
            jdbc.update("UPDATE ma_workspace SET is_default = TRUE"
                    + " WHERE tenant_id = ? AND workspace_id = ?", tenant, workspaceId);
        });
    }

    private void register(String tenant, String id, String storageId) {
        register(tenant, id, storageId, "config-" + id, "policy-" + id);
    }

    private void register(String tenant, String id, String storageId,
            String configRef, String policyRef) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                        + " workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE')",
                tenant, id, storageId, id, configRef, policyRef);
    }

    private void grant(String tenant, String workspaceId, String actorId,
            boolean canCreate) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, ?)",
                tenant, workspaceId,
                actorId.getBytes(java.nio.charset.StandardCharsets.UTF_8),
                canCreate ? "OPERATOR" : "READER");
    }

    private static AuthenticatedTenantActor actor(String tenant,
            String actorId) {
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

    // The delete flow's durable footprint, as the lifecycle admission
    // writes it: a DELETE operation row naming the last-visible status,
    // then the Session row as a tombstone.
    private void recordDelete(String tenant, String sessionId,
            String statusBefore) {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id,"
                        + " operation_id, operation_kind,"
                        + " tenant_id, session_id, target_kind,"
                        + " target_id, actor_digest, idempotency_key,"
                        + " idempotency_digest, request_digest, request_json,"
                        + " state, phase, admission_stage, delivery_state,"
                        + " session_status_before, available_at, gmt_create,"
                        + " gmt_modified, completed_at) VALUES (?, 'SESSION', ?,"
                        + " 'op-del', 'DELETE', ?, ?, 'SESSION', ?, '',"
                        + " 'delete', ?, 'delete-digest', '{}', 'COMPLETED',"
                        + " 'COMPLETED', 'JAVA_DURABLE', 'CONFIRMED', ?, 0, 0,"
                        + " 0, 0)",
                ManagedIdentityRefs.operationRef(
                        ManagedSchemaContract.OperationKind.DELETE.name(),
                        tenant, "SESSION", sessionId, sessionId, "op-del"),
                sessionId, tenant, sessionId, sessionId,
                ManagedSchemaKeys.key("delete"), statusBefore);
        jdbc.update("UPDATE ma_session SET status = 'DELETED',"
                        + " deleted_at = 1, gmt_modified = 1, version ="
                        + " version + 1 WHERE tenant_id = ? AND session_id"
                        + " = ?",
                tenant, sessionId);
    }
}
