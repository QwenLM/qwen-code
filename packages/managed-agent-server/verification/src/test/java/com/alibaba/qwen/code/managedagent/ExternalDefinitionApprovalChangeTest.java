package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalSelection;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelSelection;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelCatalogStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.when;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:external-definition-approval-change;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ExternalDefinitionApprovalChangeTest {
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private PlatformTransactionManager manager;
    @Autowired private JdbcManagedAgentDefinitionStore definitions;
    @Autowired private ManagedModelCatalogStore catalog;
    private String tenant;
    private JdbcManagedWorkspaceRegistry extRegistry;
    private HarnessConnector harness;
    private ManagedAgentStore store;
    private ManagedAgentService service;

    @BeforeEach
    void setup() {
        tenant = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                + "display_name,config_ref,policy_ref,state) VALUES (?,'ws',1,'storage','Workspace',?,?,'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        grant("actor", "OWNER");
        extRegistry = spy(new JdbcManagedWorkspaceRegistry(jdbc));
        doReturn(true).when(extRegistry).isExternal(any());
        doReturn(true).when(extRegistry).externalFilesAvailable();
        doReturn(true).when(extRegistry).externalShellAvailable();
        doReturn(true).when(extRegistry).externalFilesAllowed(any());
        doReturn(true).when(extRegistry).externalShellAllowed(any());
        doReturn(true).when(extRegistry).externalExtensionsAllowed(any());
        doReturn(true).when(extRegistry).externalExecutionAllowed(any());

        harness = mock(HarnessConnector.class);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsAgentDefinitionApprovalSelection()).thenReturn(true);
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(true);
        when(harness.supportsAutoApproval()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsSavedLifecycle(WorkspaceToolProfiles.EXTERNAL_FILES)).thenReturn(true);
        when(harness.supportsLifecycle(WorkspaceToolProfiles.EXTERNAL_FILES)).thenReturn(true);
        when(harness.supportsSavedLifecycle(WorkspaceToolProfiles.EXTERNAL_SHELL)).thenReturn(true);
        when(harness.supportsLifecycle(WorkspaceToolProfiles.EXTERNAL_SHELL)).thenReturn(true);
        when(harness.supportsLifecycle(WorkspaceToolProfiles.SHELL)).thenReturn(true);

        var properties = new ManagedAgentProperties();
        properties.setDefinitionToolProfiles(List.of(
                WorkspaceToolProfiles.FILES,
                WorkspaceToolProfiles.SHELL,
                WorkspaceToolProfiles.EXTERNAL_FILES,
                WorkspaceToolProfiles.EXTERNAL_SHELL));
        properties.setDefinitionModels(List.of("definition-model"));
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        properties.getRuntimeBroker().setProvisioner(RuntimeProviderKinds.EXTERNAL_WORKSPACE);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp")));

        store = VerificationFixtures.managedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {}, extRegistry, properties,
                new SdkHarnessRules(), definitions, null);
        service = new ManagedAgentService(store, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, extRegistry, new SdkHarnessRules());
        ReflectionTestUtils.invokeMethod(service, "configureExternalFiles", properties);
    }

    @ParameterizedTest
    @ValueSource(strings = {WorkspaceToolProfiles.EXTERNAL_FILES, WorkspaceToolProfiles.EXTERNAL_SHELL})
    void roundTripsPublishedExternalDefinitionApprovalAndKeepsPinAndCreationPolicyImmutable(String profile)
            throws Exception {
        var rev1 = define(profile, "default", "Revision 1 instructions");
        var creationOptions = service.queryWebShellSessionOptions(tenant, "actor", rev1.agentId());
        assertThat(creationOptions.approvalMode()).isEqualTo("default");
        assertThat(creationOptions.availableApprovalModes()).containsExactly("default");
        assertThat(creationOptions.planModeSupported()).isFalse();
        assertUnsupportedMode(() -> transaction().execute(status -> service.createWorkspaceSession(
                tenant, "actor", "override-create", rev1.agentId(), Long.toString(rev1.revision()),
                null, null, List.of(), new WorkspaceSelection("ws", "."), "auto-edit")),
                List.of("default"));

        String sessionId = createPinnedSession(rev1, "create-pinned");
        var initial = service.queryWebShellSessionApproval(tenant, "actor", sessionId);
        assertThat(initial.supported()).isTrue();
        assertThat(initial.approvalMode()).isEqualTo("default");
        assertThat(initial.approvalRevision()).isZero();
        assertThat(initial.planModeSupported()).isFalse();
        assertThat(initial.availableApprovalModes()).containsExactly("default", "auto", "auto-edit", "yolo");

        // Publish a newer revision to verify the Session pin stays unchanged.
        var rev2 = updateDefinition(rev1.agentId(), profile, "auto-edit", "Revision 2 instructions");
        assertThat(rev2.revision()).isEqualTo(2L);

        var toAutoEdit = change(sessionId, "actor", "to-auto-edit", "auto-edit", 0L);
        assertThat(toAutoEdit.approvalMode()).isEqualTo("auto-edit");
        assertThat(toAutoEdit.approvalRevision()).isEqualTo(1L);
        assertThat(toAutoEdit.replayed()).isFalse();

        // Idempotent retry returns the original receipt without advancing revision.
        var replayed = change(sessionId, "actor", "to-auto-edit", "auto-edit", 0L);
        assertThat(replayed.approvalMode()).isEqualTo("auto-edit");
        assertThat(replayed.approvalRevision()).isEqualTo(1L);
        assertThat(replayed.replayed()).isTrue();

        // Reusing the same idempotency key with different content conflicts and leaves policy intact.
        assertCode(() -> change(sessionId, "actor", "to-auto-edit", "default", 0L), "idempotency_conflict");
        // Stale expectedRevision conflicts and leaves policy intact.
        assertCode(() -> change(sessionId, "actor", "stale-rev", "default", 0L), "approval_selection_conflict");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", sessionId).approvalMode())
                .isEqualTo("auto-edit");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", sessionId).approvalRevision())
                .isEqualTo(1L);

        var turn1 = admitTextTurn(sessionId, "turn-1", "first turn under auto-edit");
        assertThat(store.findTurnApprovalSelection(tenant, sessionId, turn1))
                .isEqualTo(new WebShellApprovalSelection("auto-edit", 1L));
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND session_id=?", tenant, sessionId);

        var backToDefault = change(sessionId, "actor", "back-default", "default", 1L);
        assertThat(backToDefault.approvalMode()).isEqualTo("default");
        assertThat(backToDefault.approvalRevision()).isEqualTo(2L);

        var turn2 = admitTextTurn(sessionId, "turn-2", "second turn under default");
        assertThat(store.findTurnApprovalSelection(tenant, sessionId, turn2))
                .isEqualTo(new WebShellApprovalSelection("default", 2L));

        // Reconnect/readback via WebShell summary, Public session, and private Session Store.
        var summary = service.getWebShellSession(tenant, "actor", sessionId);
        assertThat(summary.approvalMode()).isEqualTo("default");
        assertThat(summary.initialApprovalMode()).isEqualTo("default");
        assertThat(summary.approvalRevision()).isEqualTo(2L);
        assertThat(summary.capabilities().approvalModeChange()).isTrue();
        assertThat(summary.planModeSupported()).isFalse();

        var publicSession = service.getPublicSession(tenant, "actor", sessionId);
        assertThat(publicSession.agentId()).isEqualTo(rev1.agentId());
        assertThat(publicSession.agentRevision()).isEqualTo("1");
        assertThat(publicSession.agentDefinitionDigest()).isEqualTo(rev1.digest());

        var privateStore = VerificationFixtures.managedSessionStore(jdbc);
        String token = "external-def-approval-writer-token-0123456789";
        var writer = transaction().execute(status -> privateStore.acquireWriter(
                tenant, sessionId, token, new AcquireWriterRequest("ws", "writer", 60_000L)));
        var liveQuery = new AuthorizeLifecycleRequest("ws", "writer", writer.writerGeneration());
        assertThat(privateStore.approvalSelection(tenant, sessionId, token, liveQuery))
                .containsExactlyInAnyOrderEntriesOf(Map.of("mode", "default", "revision", 2L));
    }

    @Test
    void externalShellAdmitsYoloAndAutoWhenSupportedDegradesWithoutFeatureAndRejectsPlanMode() throws Exception {
        var shellDef = define(WorkspaceToolProfiles.EXTERNAL_SHELL, "default", "Shell agent");
        String shellSession = createPinnedSession(shellDef, "create-shell");

        // Older Harness without external-shell-approval-selection/1 stays on asking modes.
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(false);
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", shellSession).availableApprovalModes())
                .containsExactly("default", "auto-edit");
        for (String rejected : List.of("yolo", "auto")) {
            assertUnsupportedMode(
                    () -> change(shellSession, "actor", "shell-old-" + rejected, rejected, 0L),
                    List.of("default", "auto-edit"));
        }

        // With external-shell-approval-selection/1 active, external Shell admits yolo and auto while refusing planMode.
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(true);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(
                tenant, "actor", shellSession, "shell-plan", "default", 0L, Boolean.TRUE)),
                "unsupported_feature");
        var shellToYolo = change(shellSession, "actor", "shell-yolo", "yolo", 0L);
        assertThat(shellToYolo.approvalMode()).isEqualTo("yolo");
        assertThat(shellToYolo.approvalRevision()).isEqualTo(1L);
        var shellToAuto = change(shellSession, "actor", "shell-auto", "auto", 1L);
        assertThat(shellToAuto.approvalMode()).isEqualTo("auto");
        assertThat(shellToAuto.approvalRevision()).isEqualTo(2L);

        // Private store live readback returns the selected auto mode for external Shell.
        var privateStore = VerificationFixtures.managedSessionStore(jdbc);
        String token = "external-shell-guard-writer-token-0123456789";
        var writer = transaction().execute(status -> privateStore.acquireWriter(
                tenant, shellSession, token, new AcquireWriterRequest("ws", "writer", 60_000L)));
        assertThat(privateStore.approvalSelection(tenant, shellSession, token,
                new AuthorizeLifecycleRequest("ws", "writer", writer.writerGeneration())))
                .containsExactlyInAnyOrderEntriesOf(Map.of("mode", "auto", "revision", 2L));

        var filesDef = define(WorkspaceToolProfiles.EXTERNAL_FILES, "default", "Files agent");
        String filesSession = createPinnedSession(filesDef, "create-files");
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(
                tenant, "actor", filesSession, "files-plan", "default", 0L, Boolean.TRUE)),
                "unsupported_feature");
        var toYolo = change(filesSession, "actor", "files-yolo", "yolo", 0L);
        assertThat(toYolo.approvalMode()).isEqualTo("yolo");
        assertThat(toYolo.approvalRevision()).isEqualTo(1L);
        var toAuto = change(filesSession, "actor", "files-auto", "auto", 1L);
        assertThat(toAuto.approvalMode()).isEqualTo("auto");
        assertThat(toAuto.approvalRevision()).isEqualTo(2L);

        // A pinned definition compiled with yolo on external Shell is refused at creation
        // regardless of the capability: published Shell definitions must start asking (#13271),
        // and only the Session owner may select Full Access afterwards.
        var yoloDef = define(WorkspaceToolProfiles.EXTERNAL_SHELL, "yolo", "Pinned yolo agent");
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(false);
        assertCode(() -> createPinnedSession(yoloDef, "create-pinned-yolo"), "workspace_unavailable");
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(true);
        assertCode(() -> createPinnedSession(yoloDef, "create-pinned-yolo-capable"), "workspace_unavailable");
    }

    @ParameterizedTest
    @ValueSource(strings = {WorkspaceToolProfiles.EXTERNAL_FILES, WorkspaceToolProfiles.EXTERNAL_SHELL})
    void enforcesOwnershipWorkspaceAccessChildLineageAndExternalRegistration(String profile) throws Exception {
        var def = define(profile, "default", "Guarded agent");
        String sessionId = createPinnedSession(def, "create-guarded");

        // Non-owner OPERATOR is forbidden; non-reader gets 404.
        grant("other-operator", "OPERATOR");
        assertThat(service.queryWebShellSessionApproval(tenant, "other-operator", sessionId).supported()).isFalse();
        assertCode(() -> change(sessionId, "other-operator", "non-owner", "auto-edit", 0L),
                "session_operation_forbidden");
        assertCode(() -> change(sessionId, "stranger", "stranger", "auto-edit", 0L), "session_not_found");

        // Owner demoted to READER is forbidden.
        grant("actor", "READER");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", sessionId).supported()).isFalse();
        assertCode(() -> change(sessionId, "actor", "demoted", "auto-edit", 0L), "session_operation_forbidden");
        grant("actor", "OWNER");

        // External registration refusal disables query and rejects change.
        if (WorkspaceToolProfiles.EXTERNAL_SHELL.equals(profile)) {
            doReturn(false).when(extRegistry).externalShellAllowed(any());
        } else {
            doReturn(false).when(extRegistry).externalFilesAllowed(any());
        }
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", sessionId).supported()).isFalse();
        assertCode(() -> change(sessionId, "actor", "reg-revoked", "auto-edit", 0L), "unsupported_feature");
        doReturn(true).when(extRegistry).externalShellAllowed(any());
        doReturn(true).when(extRegistry).externalFilesAllowed(any());

        // Child Session is refused on both query and change and produces no Turn snapshot or live readback.
        String priorPrompt = admitTextTurn(sessionId, "pre-child-turn", "before child");
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND session_id=?", tenant, sessionId);
        jdbc.update("UPDATE ma_session SET parent_session_id='parent-1', root_session_id='parent-1',"
                + " parent_child_run_id='run-1', child_depth=1 WHERE tenant_id=? AND session_id=?",
                tenant, sessionId);
        var childApproval = service.queryWebShellSessionApproval(tenant, "actor", sessionId);
        assertThat(childApproval.supported()).isFalse();
        assertThat(childApproval.availableApprovalModes()).containsExactly("default");
        assertThat(service.getWebShellSession(tenant, "actor", sessionId).capabilities().approvalModeChange())
                .isFalse();
        assertCode(() -> change(sessionId, "actor", "child-change", "auto-edit", 0L), "unsupported_feature");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", sessionId).approvalRevision()).isZero();
        assertThat(store.findTurnApprovalSelection(tenant, sessionId, priorPrompt)).isNull();
        var privateStore = VerificationFixtures.managedSessionStore(jdbc);
        String token = "external-child-guard-writer-token-0123456789";
        var writer = transaction().execute(status -> privateStore.acquireWriter(
                tenant, sessionId, token, new AcquireWriterRequest("ws", "writer", 60_000L)));
        assertThat(privateStore.approvalSelection(tenant, sessionId, token,
                new AuthorizeLifecycleRequest("ws", "writer", writer.writerGeneration()))).isNull();
    }

    @ParameterizedTest
    @CsvSource({
        "hosted-workspace-external-files/1,false,false",
        "hosted-workspace-external-files/1,true,false",
        "hosted-workspace-external-files/1,false,true",
        "hosted-workspace-external-files/1,true,true",
        "hosted-workspace-external-shell/1,true,false",
        "hosted-workspace-external-shell/1,true,true"
    })
    void enforcesHarnessCapabilitiesAndLiveChangeBarriers(
            String profile, boolean generic, boolean custom) throws Exception {
        var def = define(profile, "default", "Capability agent");
        String sessionId = createPinnedSession(def, "create-cap");
        when(harness.supportsApprovalSelection()).thenReturn(generic);
        when(harness.supportsAgentDefinitionApprovalSelection()).thenReturn(custom);
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", sessionId).supported())
                .isEqualTo(generic && custom);
        if (!generic || !custom) {
            assertCode(() -> change(sessionId, "actor", "cap-denied", "auto-edit", 0L), "unsupported_feature");
            return;
        }
        // Active Turn blocks change when live-approval-selection/1 is absent, and succeeds when present.
        String promptId = admitTextTurn(sessionId, "active-turn", "running turn");
        when(harness.supportsLiveApprovalSelection()).thenReturn(false);
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", sessionId).liveSupported()).isFalse();
        assertCode(() -> change(sessionId, "actor", "idle-only", "auto-edit", 0L), "turn_active");
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", sessionId).liveSupported()).isTrue();
        var liveChanged = change(sessionId, "actor", "live-ok", "auto-edit", 0L);
        assertThat(liveChanged.approvalMode()).isEqualTo("auto-edit");
        assertThat(liveChanged.approvalRevision()).isEqualTo(1L);
        // The already-admitted Turn keeps its immutable revision-0 snapshot.
        assertThat(store.findTurnApprovalSelection(tenant, sessionId, promptId))
                .isEqualTo(new WebShellApprovalSelection("default", 0L));

        // Losing agent-definition-approval-selection/1 disables workspaceTurns while keeping Actions and replay.
        when(harness.supportsAgentDefinitionApprovalSelection()).thenReturn(false);
        var degraded = service.getWebShellSession(tenant, "actor", sessionId);
        assertThat(degraded.capabilities().approvalModeChange()).isFalse();
        assertThat(degraded.capabilities().workspaceTurns()).isFalse();
        assertThat(degraded.capabilities().actions()).isTrue();
        assertThat(change(sessionId, "actor", "live-ok", "auto-edit", 0L).replayed()).isTrue();
    }

    @Test
    void preservesLegacyNullSnapshotFallbackAndBuiltInAndOrdinaryShellOnExternalWorkspace() throws Exception {
        // Legacy pre-change NULL snapshot on pinned external-files falls back at rev 0 and fails closed at rev > 0.
        var extDef = define(WorkspaceToolProfiles.EXTERNAL_FILES, "default", "Legacy external agent");
        String extSession = createPinnedSession(extDef, "create-legacy-ext");
        String legacyPrompt = admitTextTurn(extSession, "legacy-turn", "legacy prompt");
        jdbc.update("UPDATE ma_turn SET status='COMPLETED', approval_mode=NULL, approval_revision=NULL,"
                + " is_plan_enabled=NULL WHERE tenant_id=? AND session_id=?", tenant, extSession);
        assertThat(store.findTurnApprovalSelection(tenant, extSession, legacyPrompt)).isNull();
        change(extSession, "actor", "post-legacy", "auto-edit", 0L);
        assertCode(() -> store.findTurnApprovalSelection(tenant, extSession, legacyPrompt),
                "approval_snapshot_missing");

        // Ordinary Shell on an external Workspace keeps yolo/auto available (effective profile governs).
        var ordinaryShellDef = define(WorkspaceToolProfiles.SHELL, "default", "Ordinary shell on external ws");
        String ordinaryShellSession = createPinnedSession(ordinaryShellDef, "create-ordinary-shell");
        var ordinaryOptions = service.queryWebShellSessionApproval(tenant, "actor", ordinaryShellSession);
        assertThat(ordinaryOptions.supported()).isTrue();
        assertThat(ordinaryOptions.availableApprovalModes()).containsExactly("default", "auto", "auto-edit", "yolo");
        assertThat(change(ordinaryShellSession, "actor", "ordinary-yolo", "yolo", 0L).approvalMode())
                .isEqualTo("yolo");

        // Built-in qwen-code on external-shell matches ordinary Shell when external-shell-approval-selection/1 is on.
        String builtInShell = transaction().execute(status -> service.createWorkspaceSession(
                tenant, "actor", "create-builtin-ext-shell", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "default", null, null, null, null, null, null, null,
                WorkspaceToolProfiles.EXTERNAL_SHELL)).sessionId();
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", builtInShell).availableApprovalModes())
                .containsExactly("default", "auto", "auto-edit", "yolo");
        assertThat(change(builtInShell, "actor", "builtin-auto-edit", "auto-edit", 0L).approvalMode())
                .isEqualTo("auto-edit");
        assertThat(change(builtInShell, "actor", "builtin-yolo", "yolo", 1L).approvalMode())
                .isEqualTo("yolo");
        assertThat(change(builtInShell, "actor", "builtin-auto", "auto", 2L).approvalMode())
                .isEqualTo("auto");
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void selectsCatalogModelAtCreationForPublishedDefinition(boolean fullExecution) throws Exception {
        ReflectionTestUtils.setField(service, "externalExecutionConfiguration", fullExecution);
        catalog.putCatalog(tenant, null, List.of(
                new ManagedModelCatalogStore.CatalogEntry("model-a", "A", 32_768L, List.of("low", "high"), null),
                new ManagedModelCatalogStore.CatalogEntry("model-other", "Other", null, null, List.of("other"))));
        var definition = define(WorkspaceToolProfiles.EXTERNAL_SHELL, "default", "Model agent",
                Map.of("id", "definition-model"));
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", definition.agentId())
                .modelSelectionSupported()).isFalse();
        assertCode(() -> createWithModel(definition, "model-a", "high"), "unsupported_feature");

        when(harness.supportsModelSelection()).thenReturn(true);
        when(harness.supportsReasoningEffort()).thenReturn(true);
        when(harness.supportsHostModelCatalog()).thenReturn(true);
        var options = service.queryWebShellSessionOptions(tenant, "actor", definition.agentId());
        assertThat(options.modelSelectionSupported()).isTrue();
        assertThat(options.reasoningEffortSupported()).isTrue();
        assertThat(options.models()).extracting(option -> option.modelId()).containsExactly("model-a");
        assertCode(() -> createWithModel(definition, "model-other", null), "unsupported_model");
        assertCode(() -> createWithModel(definition, "model-a", "max"), "unsupported_reasoning_effort");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant))
                .isZero();

        String sessionId = createWithModel(definition, "model-a", "high");
        var selected = new WebShellModelSelection("model-a", 1, "high");
        var summary = service.getWebShellSession(tenant, "actor", sessionId);
        assertThat(summary.modelSelection()).isEqualTo(selected);
        assertThat(store.findSession(tenant, sessionId).orElseThrow().agentDefinitionDigest())
                .isEqualTo(definition.digest());
        assertThat(store.findTurnModelSelection(tenant, sessionId, admitTextTurn(sessionId, "first", "hello")))
                .isEqualTo(selected);
    }

    private String createWithModel(JdbcManagedAgentDefinitionStore.DefinitionRevision definition,
            String modelId, String reasoningEffort) {
        return transaction().execute(status -> service.createWorkspaceSession(
                tenant, "actor", "model-" + UUID.randomUUID(), definition.agentId(),
                Long.toString(definition.revision()), null, null, List.of(), new WorkspaceSelection("ws", "."),
                null, null, null, modelId, null, null, null, null, null, null, reasoningEffort)).sessionId();
    }

    private JdbcManagedAgentDefinitionStore.DefinitionRevision define(
            String profile, String mode, String instructions) throws Exception {
        return define(profile, mode, instructions, Map.of());
    }

    private JdbcManagedAgentDefinitionStore.DefinitionRevision define(
            String profile, String mode, String instructions, Map<String, Object> model) throws Exception {
        String agent = "agent_" + UUID.randomUUID().toString().replace("-", "");
        var content = Map.of(
                "model", model,
                "instructions", instructions,
                "tools", List.of(Map.of("type", "hosted_profile", "profile", profile)),
                "permission_policy", Map.of("approval_mode", mode));
        String body = json.writeValueAsString(content);
        String digest = new RequestDigests().digest(content);
        return definitions.create(tenant, "def-" + agent, digest, agent, digest.substring(7), body, 1).revision();
    }

    private JdbcManagedAgentDefinitionStore.DefinitionRevision updateDefinition(
            String agentId, String profile, String mode, String instructions) throws Exception {
        var content = Map.of(
                "model", Map.of(),
                "instructions", instructions,
                "tools", List.of(Map.of("type", "hosted_profile", "profile", profile)),
                "permission_policy", Map.of("approval_mode", mode));
        String body = json.writeValueAsString(content);
        String digest = new RequestDigests().digest(content);
        return definitions.update(tenant, "def-update-" + UUID.randomUUID(), digest, agentId,
                digest.substring(7), body, 2).revision();
    }

    private String createPinnedSession(
            JdbcManagedAgentDefinitionStore.DefinitionRevision definition, String key) {
        return transaction().execute(status -> service.createWorkspaceSession(
                tenant, "actor", key + "-" + UUID.randomUUID(), definition.agentId(),
                Long.toString(definition.revision()), null, null, List.of(),
                new WorkspaceSelection("ws", "."))).sessionId();
    }

    private String admitTextTurn(String sessionId, String key, String text) {
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", text));
        var admitted = transaction().execute(status -> store.insertTurnCommand(
                tenant, "SUBMIT_TURN", key + "-" + UUID.randomUUID(), "digest-" + key,
                sessionId, input, SubmitHarnessTurn.computePayloadDigest(input), "actor"));
        return store.findTurn(tenant, sessionId, admitted.turnId()).orElseThrow().promptId();
    }

    private WebShellApprovalChangeResult change(
            String sessionId, String actor, String key, String mode, long revision) {
        return transaction().execute(status -> service.changeWebShellSessionApproval(
                tenant, actor, sessionId, key, mode, revision));
    }

    private void grant(String actor, String role) {
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id=? AND workspace_id=? AND actor_id=?",
                tenant, "ws", actor.getBytes(StandardCharsets.UTF_8));
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,?,?,?)",
                tenant, "ws", actor.getBytes(StandardCharsets.UTF_8), role);
    }

    private TransactionTemplate transaction() {
        return new TransactionTemplate(manager);
    }

    @Test
    void omittedProfileWithUnavailableFilesSelectsExternalShellOrRefusesWhenShellAlsoUnavailable() {
        doReturn(false).when(extRegistry).externalFilesAvailable();
        doReturn(false).when(extRegistry).externalFilesAllowed(any());
        doReturn(false).when(extRegistry).externalExtensionsAvailable();
        doReturn(false).when(extRegistry).externalExtensionsAllowed(any());
        doReturn(true).when(extRegistry).externalShellAvailable();
        doReturn(true).when(extRegistry).externalShellAllowed(any());

        String sessionId = transaction().execute(status -> service.createWorkspaceSession(
                tenant, "actor", "null-profile-shell-only", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "default")).sessionId();
        assertThat(jdbc.queryForObject(
                "SELECT tool_profile FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, sessionId)).isEqualTo(WorkspaceToolProfiles.EXTERNAL_SHELL);

        doReturn(false).when(extRegistry).externalShellAvailable();
        doReturn(false).when(extRegistry).externalShellAllowed(any());
        assertThatThrownBy(() -> transaction().execute(status -> service.createWorkspaceSession(
                tenant, "actor", "null-profile-neither", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "default")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                });
    }

    private void assertCode(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }

    private void assertUnsupportedMode(Runnable action, List<String> expectedModes) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getCode()).isEqualTo("unsupported_approval_mode");
            assertThat(error.getDetails()).containsEntry("availableApprovalModes", expectedModes);
        });
    }
}
