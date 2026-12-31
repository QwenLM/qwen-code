package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.api.ManagedModelPreferenceController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelSelection;
import com.alibaba.qwen.code.managedagent.model.ReasoningDeclaration;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelCatalogStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelCatalogStore.CatalogEntry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelPreferenceStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.when;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:model-selection;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedModelSelectionTest {
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private JdbcManagedAgentDefinitionStore definitions;
    @Autowired private PlatformTransactionManager manager;
    private String tenant;
    private String session;
    private ManagedAgentStore store;
    private ManagedAgentService service;
    private HarnessConnector harness;

    @BeforeEach
    void setup() {
        tenant = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                + "display_name,config_ref,policy_ref,state) VALUES (?,'ws',1,'storage','Workspace',?,?,'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        grant("actor", "OWNER");
        store = store(true);
        harness = mock(HarnessConnector.class);
        when(harness.supportsModelSelection()).thenReturn(true);
        service = service(store);
        session = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "create",
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."))).sessionId();
    }

    @ParameterizedTest
    @ValueSource(strings = {"default", "auto-edit", "yolo"})
    void creationFreezesPublishedModelAndApprovalBeforeFirstTurn(String mode) {
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        for (String model : List.of("model-a", "model-b")) {
            String key = "create-" + model;
            var input = List.of(new InputBlock(
                    "input_text", "first"));
            var admitted = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", key,
                    "qwen-code", null, null, null, input, new WorkspaceSelection("ws", "."), mode, null, null, model));
            var created = store.requireSession(tenant, admitted.sessionId());
            assertThat(created.agentId()).isEqualTo("qwen-code");
            assertThat(created.agentDefinitionDigest()).isNull();
            assertThat(created.approvalMode()).isEqualTo(mode);
            var turn = store.findTurn(tenant, admitted.sessionId(), admitted.turnId()).orElseThrow();
            assertThat(store.findTurnModelSelection(tenant, admitted.sessionId(), turn.promptId()))
                    .isEqualTo(new WebShellModelSelection(model, 1));
            assertThat(jdbc.queryForMap("SELECT approval_mode, approval_revision FROM ma_turn"
                    + " WHERE tenant_id=? AND session_id=?", tenant, admitted.sessionId()))
                    .containsEntry("approval_mode", mode).containsEntry("approval_revision", 0L);
            when(harness.supportsModelSelection()).thenReturn(false);
            assertThat(transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", key,
                    "qwen-code", null, null, null, input, new WorkspaceSelection("ws", "."), mode, null, null, model))
                    .sessionId()).isEqualTo(admitted.sessionId());
            assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", key,
                    "qwen-code", null, null, null, input, new WorkspaceSelection("ws", "."), mode, null, null,
                    model.equals("model-a") ? "model-b" : "model-a")), "idempotency_conflict");
            when(harness.supportsModelSelection()).thenReturn(true);
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void initialModelSelectionPreservesPublicChildAdmission(boolean childrenSupported) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/model-selection")));
        properties.setModelCatalog(List.of(option("model-a")));
        var enabled = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsPublicChildAgents()).thenReturn(childrenSupported);
        var input = List.of(new InputBlock("input_text", "first"));
        var admitted = transaction().execute(status -> service(enabled).createWorkspaceSession(tenant, "actor", "combined",
                "qwen-code", null, null, null, input, new WorkspaceSelection("ws", "."), "auto-edit", null, null, "model-a"));
        var created = enabled.requireSession(tenant, admitted.sessionId());
        assertThat(created.publicChildAgentsVersion()).isEqualTo(childrenSupported ? 1 : 0);
        assertThat(created.approvalMode()).isEqualTo("auto-edit");
        var turn = enabled.findTurn(tenant, admitted.sessionId(), admitted.turnId()).orElseThrow();
        assertThat(enabled.findTurnModelSelection(tenant, admitted.sessionId(), turn.promptId()))
                .isEqualTo(new WebShellModelSelection("model-a", 1));
        when(harness.supportsPublicChildAgents()).thenReturn(!childrenSupported);
        assertThat(transaction().execute(status -> service(enabled).createWorkspaceSession(tenant, "actor", "combined",
                "qwen-code", null, null, null, input, new WorkspaceSelection("ws", "."), "auto-edit", null, null, "model-a"))
                .sessionId()).isEqualTo(admitted.sessionId());
        assertThat(enabled.requireSession(tenant, admitted.sessionId()).publicChildAgentsVersion())
                .isEqualTo(childrenSupported ? 1 : 0);
    }

    @Test
    void initialModelRefusesUnsupportedCatalogCapabilityWithoutCreatingSession() {
        int before = jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant);
        assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "unknown",
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."), null, null, null,
                "unknown")), "unsupported_model");
        when(harness.supportsModelSelection()).thenReturn(false);
        assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "unsupported",
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."), null, null, null,
                "model-a")), "unsupported_feature");
        when(harness.supportsModelSelection()).thenReturn(true);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant))
                .isEqualTo(before);
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", "qwen-code").modelSelectionSupported()).isTrue();
    }

    @Test
    void publishedDefinitionSelectsCatalogModelOnLocalWorkspaceAndRefusesWhenFilesOff() throws Exception {
        String agent = "agent_" + UUID.randomUUID().toString().replace("-", "");
        var content = Map.of(
                "model", Map.of("id", "definition-model"),
                "instructions", "Local model agent",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", WorkspaceToolProfiles.FILES)),
                "permission_policy", Map.of("approval_mode", "default"));
        String body = json.writeValueAsString(content);
        String digest = new RequestDigests().digest(content);
        var definition = definitions.create(
                tenant, "def-" + agent, digest, agent, digest.substring(7), body, 1).revision();

        var enabledProps = new ManagedAgentProperties();
        enabledProps.getHarness().setWorkspaceFilesEnabled(true);
        enabledProps.setDefinitionToolProfiles(List.of(WorkspaceToolProfiles.FILES));
        enabledProps.setDefinitionModels(List.of("definition-model"));
        enabledProps.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/model-selection")));
        enabledProps.setModelCatalog(List.of(option("model-a"), option("model-b")));
        var enabledStore = VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                registry, enabledProps, new SdkHarnessRules(), definitions, null);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        var enabledService = service(enabledStore);

        var options = enabledService.queryWebShellSessionOptions(tenant, "actor", definition.agentId());
        assertThat(options.modelSelectionSupported()).isTrue();
        assertThat(options.models()).extracting(option -> option.modelId()).containsExactly("model-a", "model-b");

        var input = List.of(new InputBlock("input_text", "first"));
        var admitted = transaction().execute(status -> enabledService.createWorkspaceSession(tenant, "actor",
                "def-local-model", definition.agentId(), Long.toString(definition.revision()), null, null, input,
                new WorkspaceSelection("ws", "."), null, null, null, "model-a"));
        var created = enabledStore.requireSession(tenant, admitted.sessionId());
        assertThat(created.agentId()).isEqualTo(definition.agentId());
        assertThat(created.agentDefinitionDigest()).isEqualTo(definition.digest());
        var turn = enabledStore.findTurn(tenant, admitted.sessionId(), admitted.turnId()).orElseThrow();
        assertThat(enabledStore.findTurnModelSelection(tenant, admitted.sessionId(), turn.promptId()))
                .isEqualTo(new WebShellModelSelection("model-a", 1));
        assertThat(enabledService.getWebShellSession(tenant, "actor", admitted.sessionId()).modelSelection())
                .isEqualTo(new WebShellModelSelection("model-a", 1));

        when(harness.supportsHostModelCatalog()).thenReturn(true);
        when(harness.supportsReasoningEffort()).thenReturn(true);
        when(harness.supportsModelReasoning()).thenReturn(true);
        var catalogs = new ManagedModelCatalogStore(jdbc, json, enabledProps);
        catalogs.putCatalog(tenant, null, List.of(new CatalogEntry("declared", "Declared", null, null, null,
                new ReasoningDeclaration("dashscope-thinking", null, null, null))));
        var thinkingOff = transaction().execute(status -> enabledService.createWorkspaceSession(tenant, "actor",
                "def-thinking-off", definition.agentId(), Long.toString(definition.revision()), null, null, input,
                new WorkspaceSelection("ws", "."), null, null, null, "declared", null, null, null, null, null, null,
                "none"));
        assertThat(enabledService.getWebShellSession(tenant, "actor", thinkingOff.sessionId()).modelSelection())
                .isEqualTo(new WebShellModelSelection("declared", 1, "none"));
        catalogs.deleteCatalog(tenant, null);

        var filesOffProps = new ManagedAgentProperties();
        filesOffProps.getHarness().setWorkspaceFilesEnabled(false);
        filesOffProps.setDefinitionToolProfiles(List.of(WorkspaceToolProfiles.FILES));
        filesOffProps.setDefinitionModels(List.of("definition-model"));
        filesOffProps.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/model-selection")));
        filesOffProps.setModelCatalog(List.of(option("model-a"), option("model-b")));
        var filesOffStore = VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                registry, filesOffProps, new SdkHarnessRules(), definitions, null);
        var filesOffService = service(filesOffStore);

        assertThat(filesOffService.queryWebShellSessionOptions(tenant, "actor", definition.agentId())
                .modelSelectionSupported()).isFalse();
        int before = jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant);
        assertThatThrownBy(() -> transaction().execute(status -> filesOffService.createWorkspaceSession(tenant, "actor",
                "def-local-files-off", definition.agentId(), Long.toString(definition.revision()), null, null,
                List.of(), new WorkspaceSelection("ws", "."), null, null, null, "model-a")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("unsupported_model");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id=?", Integer.class, tenant))
                .isEqualTo(before);
    }

    @Test
    void publishesOnlyHostCatalogAndPersistsSelectionWithoutChangingAgentIdentity() {
        var before = store.requireSession(tenant, session);
        var options = service.queryWebShellSessionModels(tenant, "actor", session);
        assertThat(options.supported()).isTrue();
        assertThat(options.models()).extracting(option -> option.modelId()).containsExactly("model-a", "model-b");
        assertThat(options.modelSelection()).isEqualTo(new WebShellModelSelection(null, 0));
        var changed = change("actor", "first", "model-a", 0);
        assertThat(changed.modelSelection()).isEqualTo(new WebShellModelSelection("model-a", 1));
        assertThat(changed.replayed()).isFalse();
        var after = store.requireSession(tenant, session);
        assertThat(after.agentId()).isEqualTo(before.agentId());
        assertThat(after.agentRevision()).isEqualTo(before.agentRevision());
        assertThat(after.agentDefinitionDigest()).isEqualTo(before.agentDefinitionDigest());
        assertThat(after.approvalMode()).isEqualTo(before.approvalMode());
        assertThat(store(true).findModelSelections(tenant, List.of(session))).containsEntry(session, changed.modelSelection());
        var summary = service.getWebShellSession(tenant, "actor", session);
        assertThat(summary.modelSelection()).isEqualTo(changed.modelSelection());
        assertThat(summary.capabilities().modelChange()).isTrue();
        assertThat(service.listWebShellSessions(tenant, "actor", null, 100).data()).singleElement()
                .satisfies(row -> assertThat(row.modelSelection()).isEqualTo(changed.modelSelection()));
    }

    @Test
    void workflowChildFirstTurnDoesNotInheritTheParentsSelectedModel() {
        change("actor", "selected-parent", "model-a", 0);
        var input = List.<Map<String, Object>>of(Map.of("type", "workflow_launch"));
        var child = transaction().execute(status -> store.insertChildSessionCommand(
                tenant, session, "workflow-child", "child-digest", "Workflow", input,
                SubmitHarnessTurn.computePayloadDigest(input),
                new SessionLineage(session, session, "workflow-run", 1)));
        assertThat(child.turnId()).isNotNull();
        var firstTurn = store.findTurn(tenant, child.sessionId(), child.turnId()).orElseThrow();
        assertThat(jdbc.queryForMap("SELECT model_id, model_revision FROM ma_session"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, child.sessionId()))
                .containsEntry("model_id", null).containsEntry("model_revision", 0L);
        assertThat(store.findTurnModelSelection(tenant, child.sessionId(), firstTurn.promptId())).isNull();
        assertThat(store.findModelSelections(tenant, List.of(session)))
                .containsEntry(session, new WebShellModelSelection("model-a", 1));
    }

    @Test
    void completedReplayPrecedesCurrentCatalogRoleAndRevisionGates() {
        var original = change("actor", "first", "model-a", 0);
        change("actor", "second", "model-b", 1);
        grant("actor", "READER");
        when(harness.supportsModelSelection()).thenReturn(false);
        var disabled = service(store(false));
        var replayed = transaction().execute(status -> disabled.changeWebShellSessionModel(
                tenant, "actor", session, "first", "model-a", 0));
        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.modelSelection()).isEqualTo(original.modelSelection());
        assertThat(store.findModelSelections(tenant, List.of(session)).get(session))
                .isEqualTo(new WebShellModelSelection("model-b", 2));
        assertThatThrownBy(() -> change("actor", "first", "model-b", 0))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
    }

    @Test
    void actorsHaveIndependentKeysAndRevocationCannotReplayWithoutReadAccess() {
        change("actor", "shared", "model-a", 0);
        grant("operator", "OPERATOR");
        assertThat(change("operator", "shared", "model-b", 1).modelSelection().revision()).isEqualTo(2);
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id=? AND actor_id=?", tenant, "operator");
        assertCode(() -> change("operator", "shared", "model-b", 1), "session_not_found");
    }

    @Test
    void activeTurnPinsItsModelAndFutureTurnsTakeTheNewSelection() {
        change("actor", "first", "model-a", 0);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var turn = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "turn-a",
                "digest-a", session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        String prompt = store.findTurn(tenant, session, turn.turnId()).orElseThrow().promptId();
        jdbc.update("UPDATE ma_turn SET status='RUNNING' WHERE tenant_id=? AND turn_id=?", tenant, turn.turnId());
        assertThat(change("actor", "second", "model-b", 1).modelSelection())
                .isEqualTo(new WebShellModelSelection("model-b", 2));
        assertThat(store.findModelSelections(tenant, List.of(session)))
                .containsEntry(session, new WebShellModelSelection("model-b", 2));
        assertThat(store.findTurnModelSelection(tenant, session, prompt))
                .isEqualTo(new WebShellModelSelection("model-a", 1));
        assertThat(store.findTurn(tenant, session, turn.turnId()).orElseThrow().status()).isEqualTo("RUNNING");
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND turn_id=?", tenant, turn.turnId());
        assertThat(store(true).findTurnModelSelection(tenant, session, prompt))
                .isEqualTo(new WebShellModelSelection("model-a", 1));
        var next = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "turn-b",
                "digest-b", session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        String nextPrompt = store.findTurn(tenant, session, next.turnId()).orElseThrow().promptId();
        assertThat(store.findTurnModelSelection(tenant, session, nextPrompt))
                .isEqualTo(new WebShellModelSelection("model-b", 2));
        assertThat(transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "turn-a",
                "digest-a", session, input, SubmitHarnessTurn.computePayloadDigest(input))).replayed()).isTrue();
    }

    @Test
    void pendingApprovalDoesNotBlockFutureModelSelectionOrResolveTheAction() {
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,"
                + "domain,record_id,revision,gmt_create,record_kind,state,action_id,action_version,options_json)"
                + " VALUES (?,?,'action','action',1,1,'ACTION','requested','action',1,?)", tenant, session,
                "{\"expiresAt\":" + (System.currentTimeMillis() + 100_000) + "}");
        assertThat(change("actor", "pending-approval", "model-a", 0).modelSelection())
                .isEqualTo(new WebShellModelSelection("model-a", 1));
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_record WHERE tenant_id=?"
                + " AND session_id=? AND record_kind='ACTION'", String.class, tenant, session))
                .isEqualTo("requested");
    }

    // A model change only affects later admissions, so the live path exempts
    // unsettled SESSION_COMMAND receipts. No producer reaches that state today
    // (RENAME_SESSION settles synchronously in one transaction, UNARCHIVE is
    // held by the ACTIVE status gate), so this pins the exemption policy for
    // later commands rather than a daily path: it must fail if the gate
    // tightens back to hasOpenOperation. The change must also leave the
    // receipt belonging to the pending command unsettled.
    @Test
    void pendingSessionCommandReceiptDoesNotBlockFutureModelSelectionOrSettleTheReceipt() {
        change("actor", "first", "model-a", 0);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var turn = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "pinned-command",
                "digest-pinned-command", session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        String prompt = store.findTurn(tenant, session, turn.turnId()).orElseThrow().promptId();
        String pendingReceipt = "e".repeat(64);
        jdbc.update("INSERT INTO ma_request_receipt (receipt_key,namespace,tenant_id,scope_kind,"
                + "scope_ref,scope_id,idempotency_key,idempotency_digest,request_digest,operation,session_id,"
                + "state,gmt_create,gmt_modified) VALUES (?,'SESSION_COMMAND',?,'TENANT',?,"
                + "'RENAME_SESSION',?,?,'sha256:pending','RENAME_SESSION',?,'PENDING',1,1)",
                pendingReceipt, tenant,
                com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs.receiptScopeRef(tenant, "RENAME_SESSION"),
                "pending-rename", "p".repeat(64), session);
        assertThat(change("actor", "during-pending-command", "model-b", 1).modelSelection())
                .isEqualTo(new WebShellModelSelection("model-b", 2));
        assertThat(jdbc.queryForObject("SELECT state FROM ma_request_receipt WHERE receipt_key=?",
                String.class, pendingReceipt)).isEqualTo("PENDING");
        assertThat(store.findModelSelections(tenant, List.of(session)))
                .containsEntry(session, new WebShellModelSelection("model-b", 2));
        assertThat(store.findTurnModelSelection(tenant, session, prompt))
                .isEqualTo(new WebShellModelSelection("model-a", 1));
    }

    // A worker can hold its Runtime Session while an immutable Turn snapshot
    // runs; switching the model for later admissions must leave that binding
    // and its lifecycle state exactly as it found them.
    @Test
    void retainedRuntimeSessionDoesNotBlockFutureModelSelectionOrReleaseTheRuntimeSession() {
        change("actor", "first", "model-a", 0);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var turn = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "pinned-runtime",
                "digest-pinned-runtime", session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        String prompt = store.findTurn(tenant, session, turn.turnId()).orElseThrow().promptId();
        jdbc.update("UPDATE ma_turn SET status='RUNNING' WHERE tenant_id=? AND turn_id=?", tenant, turn.turnId());
        jdbc.update("INSERT INTO ma_runtime_session (scope_id,runtime_session_id,tenant_id,workspace_id,"
                + "workspace_generation,canonical_cwd,capability_digest,isolation_class,harness_session_id,"
                + "turn_kind,binding_id,runtime_generation,session_state,record_version,last_active_at)"
                + " VALUES (?,'retained',?,'ws','1','/tmp/model-selection','digest','session',?,"
                + "'bootstrap','binding',1,'READY',0,1)",
                "d".repeat(64), tenant, session);
        assertThat(change("actor", "during-retained-runtime", "model-b", 1).modelSelection())
                .isEqualTo(new WebShellModelSelection("model-b", 2));
        assertThat(jdbc.queryForMap("SELECT session_state, record_version FROM ma_runtime_session"
                + " WHERE tenant_id = ? AND runtime_session_id = ?", tenant, "retained"))
                .containsEntry("session_state", "READY").containsEntry("record_version", 0L);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE tenant_id = ?"
                + " AND harness_session_id = ? AND runtime_session_id = ?", Integer.class, tenant, session, "retained"))
                .isEqualTo(1);
        assertThat(store.findTurnModelSelection(tenant, session, prompt))
                .isEqualTo(new WebShellModelSelection("model-a", 1));
    }

    @ParameterizedTest
    @ValueSource(strings = {"reader", "stranger", "protocol", "model", "revision", "recovery", "turn-recovery", "cwd", "closed"})
    void refusesUnpublishedUnauthorizedOrBusyChangesWithoutAReceipt(String shape) {
        grant("reader", "READER");
        String actor = shape.equals("reader") ? "reader" : shape.equals("stranger") ? "stranger" : "actor";
        if (shape.equals("protocol")) {
            when(harness.supportsModelSelection()).thenReturn(false);
        }
        if (shape.equals("recovery")) {
            transaction().execute(status -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).acquireWriter(tenant, session,
                    "model-selection-writer-token-0123456789", new AcquireWriterRequest("ws", "writer", 60_000L)));
            jdbc.update("UPDATE ma_session_head SET recovery_status='BLOCKED' WHERE tenant_id=?", tenant);
        }
        if (shape.equals("turn-recovery")) {
            var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
            transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "parked", "digest",
                    session, input, SubmitHarnessTurn.computePayloadDigest(input)));
            jdbc.update("UPDATE ma_turn SET status='RECOVERY_BLOCKED' WHERE tenant_id=?", tenant);
        }
        if (shape.equals("cwd")) {
            transaction().execute(status -> LegacyCwdOperations.seed(jdbc, store, tenant, session, "actor", "actor-digest",
                    "cwd", "digest-cwd", "sub", 1));
        }
        if (shape.equals("closed")) {
            jdbc.update("UPDATE ma_session SET status='CLOSED' WHERE tenant_id=?", tenant);
        }
        String expected = switch (shape) {
            case "reader" -> "session_operation_forbidden";
            case "stranger" -> "session_not_found";
            case "protocol" -> "unsupported_feature";
            case "model" -> "unsupported_model";
            case "revision" -> "model_selection_conflict";
            case "closed" -> "session_state_conflict";
            default -> "session_context_busy";
        };
        assertCode(() -> change(actor, "refused", shape.equals("model") ? "unpublished" : "model-a",
                shape.equals("revision") ? 1 : 0), expected);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND operation='SET_MODEL'",
                Integer.class, tenant)).isZero();
        assertThat(store.findModelSelections(tenant, List.of(session))).isEmpty();
    }

    @Test
    void concurrentChangesCannotBothWinTheSameRevision() throws Exception {
        CountDownLatch start = new CountDownLatch(1);
        try (var executor = Executors.newFixedThreadPool(2)) {
            Callable<String> change = () -> {
                start.await();
                try {
                    return Long.toString(change("actor", UUID.randomUUID().toString(), "model-a", 0).modelSelection().revision());
                } catch (ManagedAgentException conflict) {
                    return conflict.getCode();
                }
            };
            var first = executor.submit(change);
            var second = executor.submit(change);
            start.countDown();
            assertThat(List.of(first.get(), second.get())).containsExactlyInAnyOrder("1", "model_selection_conflict");
        }
    }

    @Test
    void aSelectionCommittedDuringSummaryReadCannotReviveThePreviousContext() {
        byte[] bytes = "{\"version\":1,\"model\":\"model-a\",\"attempts\":[{\"promptTokenCount\":12,\"contextWindowSize\":100}]}"
                .getBytes(java.nio.charset.StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_resource (tenant_id,workspace_id,"
                + "session_id,resource_id,kind,schema_version,byte_length,sha256,storage_kind,inline_bytes,"
                + "state,gmt_create) VALUES (?,'ws',?,'usage','managed-hosted-model-usage',1,?,?,"
                + "'MYSQL_INLINE',?,'REFERENCED'," + ManagedSchemaTime.SQL_NOW + ")", tenant, session,
                bytes.length, ExtensionRecordJournal.sha256(bytes), bytes);
        jdbc.update("INSERT INTO ma_session_record (tenant_id,workspace_id,"
                + "session_id,domain,record_id,revision,record_resource_id,gmt_create,settled_at)"
                + " VALUES (?,'ws',?,'hosted_context_usage','latest',1,'usage',1,1)", tenant, session);
        assertThat(store.findModelContexts(tenant, List.of(session))).containsKey(session);
        var raced = spy(store);
        doAnswer(invocation -> {
            change("actor", "selected-during-read", "model-a", 0);
            return invocation.callRealMethod();
        }).when(raced).findModelSelections(tenant, List.of(session));
        var summary = service(raced).getWebShellSession(tenant, "actor", session);
        assertThat(summary.modelSelection()).isEqualTo(new WebShellModelSelection("model-a", 1));
        assertThat(summary.modelContext()).isNull();
    }

    @ParameterizedTest
    @ValueSource(strings = {"managed-hosted-model-usage", "managed-hosted-model-usage-v2"})
    void switchingPreservesStaleDiagnosticsAndNeverReplaysInvalidation(String kind) throws Exception {
        boolean diagnostics = kind.endsWith("-v2");
        byte[] bytes = diagnostics ? json.writeValueAsBytes(json.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v1.fixtures.json").toFile())
                .path("valid").get(0).path("body")) : "{\"version\":1,\"model\":\"model-a\",\"attempts\":[]}"
                        .getBytes(java.nio.charset.StandardCharsets.UTF_8);
        for (String id : List.of("usage", "new-usage")) {
            jdbc.update("INSERT INTO ma_resource (tenant_id,workspace_id,"
                    + "session_id,resource_id,kind,schema_version,byte_length,sha256,storage_kind,inline_bytes,"
                    + "state,gmt_create) VALUES (?,'ws',?,?,?,1,?,?,"
                    + "'MYSQL_INLINE',?,'REFERENCED',1)",
                    tenant, session, id, kind,
                    bytes.length, ExtensionRecordJournal.sha256(bytes), bytes);
        }
        jdbc.update("INSERT INTO ma_session_record (tenant_id,workspace_id,"
                + "session_id,domain,record_id,revision,record_resource_id,gmt_create,settled_at)"
                + " VALUES (?,'ws',?,'hosted_context_usage','latest',1,'usage',1,1)", tenant, session);
        change("actor", "a", "model-a", 0);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session)).isEqualTo(diagnostics ? 1 : 0);
        if (diagnostics) {
            assertThat(jdbc.queryForObject("SELECT settled_at FROM ma_session_record WHERE tenant_id = ? AND session_id = ?",
                    Long.class, tenant, session)).isNull();
            assertThat(jdbc.queryForObject("SELECT record_resource_id FROM ma_session_record WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, session)).isEqualTo("usage");
        }
        change("actor", "b", "model-b", 1);
        change("actor", "again-a", "model-a", 2);
        if (diagnostics) {
            jdbc.update("UPDATE ma_session_record SET revision=2,record_resource_id='new-usage',settled_at=2"
                    + " WHERE tenant_id = ? AND session_id = ? AND domain='hosted_context_usage'"
                    + " AND record_id='latest'", tenant, session);
        } else {
            jdbc.update("INSERT INTO ma_session_record (tenant_id,workspace_id,"
                    + "session_id,domain,record_id,revision,record_resource_id,gmt_create,settled_at)"
                    + " VALUES (?,'ws',?,'hosted_context_usage','latest',2,'new-usage',2,2)", tenant, session);
        }
        assertThat(change("actor", "again-a", "model-a", 2).replayed()).isTrue();
        assertThat(jdbc.queryForObject("SELECT record_resource_id FROM ma_session_record WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, session)).isEqualTo("new-usage");
        assertThat(jdbc.queryForObject("SELECT settled_at FROM ma_session_record WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, session)).isEqualTo(2);
    }

    private ManagedAgentStore store(boolean catalog) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/model-selection")));
        if (catalog) {
            properties.setModelCatalog(List.of(option("model-a"), option("model-b")));
        }
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    private ManagedAgentProperties.ModelOption option(String id) {
        var option = new ManagedAgentProperties.ModelOption();
        option.setModelId(id);
        option.setLabel("Label " + id);
        return option;
    }

    private ManagedAgentProperties.ModelOption option(String id, List<String> efforts) {
        var option = option(id);
        option.setReasoningEfforts(efforts);
        return option;
    }

    @Test
    void personalModelPreferencesAreAtomicIsolatedAndLimitedToCreationOptions() throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.setModelCatalog(List.of(option("a", List.of("low")), option("b")));
        var configured = VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var controller = new ManagedModelPreferenceController(service(configured), new ManagedModelPreferenceStore(jdbc));
        var owner = new TenantContext(tenant, "actor");
        var other = new TenantContext(tenant, "other");
        var personal = json.readTree("{\"selection\":{\"modelId\":\"a\",\"reasoningEffort\":\"low\"}}");
        var scoped = json.readTree("{\"workspaceId\":\"ws\",\"selection\":{\"modelId\":\"b\"}}");
        var empty = json.createObjectNode();
        var scope = json.createObjectNode().put("workspaceId", "ws");
        assertCode(() -> controller.update(owner, personal), "unsupported_feature");
        when(harness.supportsReasoningEffort()).thenReturn(true);
        controller.update(owner, personal);
        controller.update(owner, scoped);
        var saved = controller.query(owner, scope).getBody();
        assertThat(saved).containsEntry("user", Map.of("modelId", "a", "reasoningEffort", "low"))
                .containsEntry("workspace", Map.of("modelId", "b"));
        assertCode(() -> controller.update(other, scoped), "workspace_not_found");
        grant("other", "OWNER");
        assertThat(controller.query(other, scope).getBody()).containsOnlyKeys("models");
        controller.update(other, personal);
        controller.update(other, scoped);
        assertThat(controller.query(other, scope).getBody())
                .containsEntry("user", Map.of("modelId", "a", "reasoningEffort", "low"))
                .containsEntry("workspace", Map.of("modelId", "b"));
        var viewer = new TenantContext(tenant, "viewer");
        grant("viewer", "READER");
        assertCode(() -> controller.query(viewer, scope), "workspace_forbidden");
        assertCode(() -> controller.update(viewer, scoped), "workspace_forbidden");
        assertThat(controller.query(new TenantContext("different", "actor"), empty).getBody()).containsOnlyKeys("models");
        var missing = json.readTree("{\"selection\":{\"modelId\":\"missing\"}}");
        var wrongEffort = json.readTree("{\"selection\":{\"modelId\":\"b\",\"reasoningEffort\":\"low\"}}");
        assertCode(() -> controller.update(owner, missing), "unsupported_model");
        assertCode(() -> controller.update(owner, json.createObjectNode().putNull("selection")), "invalid_request");
        assertCode(() -> controller.update(owner, json.createObjectNode().put("actorId", "other")), "invalid_request");
        assertCode(() -> controller.update(owner, wrongEffort), "unsupported_reasoning_effort");
        var invalidEffort = json.readTree("{\"selection\":{\"modelId\":\"b\",\"reasoningEffort\":\"turbo\"}}");
        assertCode(() -> controller.update(owner, invalidEffort), "invalid_reasoning_effort");
        assertThat(controller.query(owner, scope).getBody()).isEqualTo(saved);
        controller.update(owner, json.readTree("{\"selection\":{\"modelId\":\"b\"}}"));
        assertThat(controller.update(owner, scope).getBody()).containsEntry("user", Map.of("modelId", "b"))
                .doesNotContainKey("workspace");
        controller.update(owner, empty);
        assertThat(controller.query(owner, scope).getBody()).containsOnlyKeys("models");
        assertThat(controller.query(other, scope).getBody())
                .containsEntry("user", Map.of("modelId", "a", "reasoningEffort", "low"))
                .containsEntry("workspace", Map.of("modelId", "b"));
        jdbc.update("UPDATE ma_workspace SET state='DRAINING' WHERE tenant_id=? AND workspace_id='ws'", tenant);
        assertCode(() -> controller.query(owner, scope), "workspace_forbidden");
        assertCode(() -> controller.update(owner, scoped), "workspace_forbidden");
        jdbc.update("UPDATE ma_workspace SET state='ACTIVE' WHERE tenant_id=? AND workspace_id='ws'", tenant);
        when(harness.supportsModelSelection()).thenReturn(false);
        assertThat(controller.update(owner, empty).getBody()).isEqualTo(Map.of("models", List.of()));
    }

    @Test
    void reasoningEffortLifecycleSupportsSameModelChangesModelSwitchesSnapshotsIsolationAndCapabilityGating() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/model-selection")));
        properties.setModelCatalog(List.of(
                option("gpt-5.4", List.of("low", "medium", "high", "xhigh")),
                option("qwen3.5-plus")));
        var effortStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        when(harness.supportsReasoningEffort()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        var effortService = service(effortStore);

        assertThat(effortService.queryWebShellSessionOptions(tenant, "actor", "qwen-code")
                .reasoningEffortSupported()).isTrue();
        var options = effortService.queryWebShellSessionModels(tenant, "actor", session);
        assertThat(options.reasoningEffortSupported()).isTrue();
        assertThat(options.models().get(0).reasoningEfforts())
                .containsExactly("low", "medium", "high", "xhigh");
        assertThat(options.models().get(1).reasoningEfforts()).isNull();

        var input = List.of(new InputBlock("input_text", "first"));
        var created = transaction().execute(status -> effortService.createWorkspaceSession(
                tenant, "actor", "effort-init", "qwen-code", null, null, null, input,
                new WorkspaceSelection("ws", "."), null, null, null, "gpt-5.4", null,
                null, null, null, null, null, "low"));
        var createdTurn = effortStore.findTurn(tenant, created.sessionId(), created.turnId()).orElseThrow();
        assertThat(effortStore.findTurnModelSelection(tenant, created.sessionId(), createdTurn.promptId()))
                .isEqualTo(new WebShellModelSelection("gpt-5.4", 1, "low"));
        assertThat(effortService.getWebShellSession(tenant, "actor", created.sessionId()).modelSelection())
                .isEqualTo(new WebShellModelSelection("gpt-5.4", 1, "low"));

        var secondSession = transaction().execute(status -> effortService.createWorkspaceSession(
                tenant, "actor", "effort-second", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, "gpt-5.4", null,
                null, null, null, null, null, "xhigh"));
        assertThat(effortStore.findModelSelections(tenant, List.of(created.sessionId(), secondSession.sessionId())))
                .containsEntry(created.sessionId(), new WebShellModelSelection("gpt-5.4", 1, "low"))
                .containsEntry(secondSession.sessionId(), new WebShellModelSelection("gpt-5.4", 1, "xhigh"));

        // Same model, change effort while Turn 1 is active: Turn 1 keeps "low", Session moves to rev 2 "xhigh".
        jdbc.update("UPDATE ma_turn SET status='RUNNING' WHERE tenant_id=? AND turn_id=?", tenant, created.turnId());
        var raised = transaction().execute(status -> effortService.changeWebShellSessionModel(
                tenant, "actor", created.sessionId(), "raise-effort", "gpt-5.4", 1, "xhigh"));
        assertThat(raised.replayed()).isFalse();
        assertThat(raised.modelSelection()).isEqualTo(new WebShellModelSelection("gpt-5.4", 2, "xhigh"));
        assertThat(effortStore.findTurnModelSelection(tenant, created.sessionId(), createdTurn.promptId()))
                .isEqualTo(new WebShellModelSelection("gpt-5.4", 1, "low"));

        // Replay returns original receipt; same key with different effort conflicts.
        assertThat(transaction().execute(status -> effortService.changeWebShellSessionModel(
                tenant, "actor", created.sessionId(), "raise-effort", "gpt-5.4", 1, "xhigh")).replayed()).isTrue();
        assertCode(() -> transaction().execute(status -> effortService.changeWebShellSessionModel(
                tenant, "actor", created.sessionId(), "raise-effort", "gpt-5.4", 1, "medium")), "idempotency_conflict");
        assertCode(() -> transaction().execute(status -> effortService.changeWebShellSessionModel(
                tenant, "actor", created.sessionId(), "stale-rev", "gpt-5.4", 1, "medium")), "model_selection_conflict");

        // Next Turn picks up the new effort snapshot once Turn 1 finishes.
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND turn_id=?", tenant, created.turnId());
        var turnInput = List.<Map<String, Object>>of(Map.of("type", "text", "text", "second"));
        var turn2 = transaction().execute(status -> effortStore.insertTurnCommand(tenant, "SUBMIT_TURN", "turn-2",
                "digest-turn-2", created.sessionId(), turnInput, SubmitHarnessTurn.computePayloadDigest(turnInput)));
        String prompt2 = effortStore.findTurn(tenant, created.sessionId(), turn2.turnId()).orElseThrow().promptId();
        assertThat(effortStore.findTurnModelSelection(tenant, created.sessionId(), prompt2))
                .isEqualTo(new WebShellModelSelection("gpt-5.4", 2, "xhigh"));

        // Switching to a model without effort clears reasoningEffort; requesting effort on unsupported model fails.
        assertCode(() -> transaction().execute(status -> effortService.changeWebShellSessionModel(
                tenant, "actor", created.sessionId(), "bad-tier", "gpt-5.4", 2, "max")), "unsupported_reasoning_effort");
        assertCode(() -> transaction().execute(status -> effortService.changeWebShellSessionModel(
                tenant, "actor", created.sessionId(), "toggle-model", "qwen3.5-plus", 2, "high")),
                "unsupported_reasoning_effort");
        assertCode(() -> transaction().execute(status -> effortService.changeWebShellSessionModel(
                tenant, "actor", created.sessionId(), "invalid-tier", "gpt-5.4", 2, "extreme")),
                "invalid_reasoning_effort");
        var switched = transaction().execute(status -> effortService.changeWebShellSessionModel(
                tenant, "actor", created.sessionId(), "switch-clear", "qwen3.5-plus", 2, null));
        assertThat(switched.modelSelection()).isEqualTo(new WebShellModelSelection("qwen3.5-plus", 3, null));

        // Creation validation: effort without modelId, unsupported tier, and older Harness refusal.
        assertCode(() -> transaction().execute(status -> effortService.createWorkspaceSession(
                tenant, "actor", "effort-no-model", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, null, null,
                null, null, null, null, null, "low")), "invalid_reasoning_effort");
        assertCode(() -> transaction().execute(status -> effortService.createWorkspaceSession(
                tenant, "actor", "effort-unsupported", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, "qwen3.5-plus", null,
                null, null, null, null, null, "high")), "unsupported_reasoning_effort");

        when(harness.supportsReasoningEffort()).thenReturn(false);
        assertThat(effortService.queryWebShellSessionModels(tenant, "actor", created.sessionId())
                .reasoningEffortSupported()).isFalse();
        assertCode(() -> transaction().execute(status -> effortService.createWorkspaceSession(
                tenant, "actor", "effort-old-harness", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), null, null, null, "gpt-5.4", null,
                null, null, null, null, null, "low")), "unsupported_feature");
        assertCode(() -> transaction().execute(status -> effortService.changeWebShellSessionModel(
                tenant, "actor", created.sessionId(), "change-old-harness", "gpt-5.4", 3, "low")),
                "unsupported_feature");
        // Model change without reasoningEffort still works on older Harness.
        assertThat(transaction().execute(status -> effortService.changeWebShellSessionModel(
                tenant, "actor", created.sessionId(), "plain-old-harness", "gpt-5.4", 3, null))
                .modelSelection()).isEqualTo(new WebShellModelSelection("gpt-5.4", 4, null));

        // Catalog validation rejects invalid and duplicate reasoningEfforts at startup.
        var badProps = new ManagedAgentProperties();
        badProps.setModelCatalog(List.of(option("m", List.of("invalid"))));
        assertThatThrownBy(() -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {}, registry, badProps,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules()))
                .isInstanceOf(IllegalArgumentException.class);
        var dupProps = new ManagedAgentProperties();
        dupProps.setModelCatalog(List.of(option("m", List.of("low", "low"))));
        assertThatThrownBy(() -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {}, registry, dupProps,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules()))
                .isInstanceOf(IllegalArgumentException.class);
    }

    private ManagedAgentService service(ManagedAgentStore source) {
        return new ManagedAgentService(source, new RequestDigests(), mock(HarnessCoordinator.class), harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    @Test
    void modelChangeDoesNotWaitForTheTenantPlacementGuard() throws Exception {
        try (var holder = java.util.Objects.requireNonNull(jdbc.getDataSource()).getConnection()) {
            holder.setAutoCommit(false);
            com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository.lockPlacementDomain(holder, tenant);
            try {
                assertThat(change("actor", "guarded", "model-a", 0).modelSelection())
                        .isEqualTo(new WebShellModelSelection("model-a", 1));
            } finally {
                holder.rollback();
            }
        }
    }

    @Test
    void workspaceSessionCreationDoesNotWaitForTheTenantPlacementGuard() throws Exception {
        try (var holder = java.util.Objects.requireNonNull(jdbc.getDataSource()).getConnection()) {
            holder.setAutoCommit(false);
            com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository.lockPlacementDomain(holder, tenant);
            try {
                String created = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor",
                        "create-guarded", "qwen-code", null, null, null, List.of(),
                        new WorkspaceSelection("ws", "."))).sessionId();
                assertThat(created).isNotBlank().isNotEqualTo(session);
            } finally {
                holder.rollback();
            }
        }
    }

    private WebShellModelChangeResult change(String actor, String key, String model, long revision) {
        return transaction().execute(status -> service.changeWebShellSessionModel(tenant, actor, session, key, model, revision));
    }

    private void grant(String actor, String role) {
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id=? AND workspace_id=? AND actor_id=?",
                tenant, "ws", actor);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role)"
                + " VALUES (?,?,?,?)", tenant, "ws", actor.getBytes(java.nio.charset.StandardCharsets.UTF_8), role);
    }

    private TransactionTemplate transaction() { return new TransactionTemplate(manager); }

    private void assertCode(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
