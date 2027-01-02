package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WakeStamp;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalSelection;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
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
import org.springframework.jdbc.core.RowMapper;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.math.BigInteger;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.when;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:approval-change;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedApprovalChangeTest {
    @Autowired private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;
    @Autowired private ObjectMapper json;
    @Autowired private JdbcManagedWorkspaceRegistry registry;
    @Autowired private PlatformTransactionManager manager;
    @Autowired private JdbcManagedAgentDefinitionStore definitions;
    @Autowired private ManagedAgentStore transactionalStore;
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
        store = store();
        harness = mock(HarnessConnector.class);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsAgentDefinitionApprovalSelection()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        service = service(store);
        session = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "create",
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."))).sessionId();
    }

    @Test
    void externalDeploymentProjectsTheNegotiatedSkillsCapabilityWithoutOtherLanes() {
        // The external lane admits the caller catalog, so the Web Shell projection
        // must ask the Harness instead of hard-coding false; plan mode and input
        // attachments stay closed. Dropping `harness.supportsSessionSkills()` for
        // `false` reddens both assertions.
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setProvisioner(
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE);
        org.springframework.test.util.ReflectionTestUtils.invokeMethod(service,
                "configureExternalFiles", properties);

        when(harness.supportsSessionSkills()).thenReturn(true);
        var enabled = service.queryWebShellSessionOptions(tenant, "actor", "qwen-code");
        assertThat(enabled.skillsSupported()).isTrue();
        assertThat(enabled.planModeSupported()).isFalse();
        assertThat(enabled.inputAttachments()).isFalse();

        when(harness.supportsSessionSkills()).thenReturn(false);
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", "qwen-code").skillsSupported())
                .isFalse();
    }

    @Test
    void legacyApprovalEntriesRollBackRejectedReceiptsWithoutAnOuterTransaction() {
        for (int attempt = 0; attempt < 2; attempt++) {
            assertCode(() -> transactionalStore.changeSessionApproval(tenant, "actor", session,
                    "legacy", "digest", "default", 0, false, true), "unsupported_feature");
            assertCode(() -> transactionalStore.changeSessionApproval(tenant, "actor", session,
                    "live", "digest", "default", 0, false, true, null, false, true), "unsupported_feature");
            assertCode(() -> transactionalStore.changeSessionApproval(tenant, "actor", session,
                    "rules", "digest", "default", 0, false, true, null, false, true, null, false, false),
                    "unsupported_feature");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND operation='SET_APPROVAL'",
                    Integer.class, tenant)).isZero();
        }
    }

    @Test
    void legacyPlanEntryForwardsBothPlanValues() {
        for (boolean plan : List.of(true, false)) {
            var changed = transaction().execute(status -> store.changeSessionApproval(tenant, "actor", session,
                    "plan-" + plan, "digest", "default", plan ? 0 : 1, true, true, plan, true));
            assertThat(changed.planMode()).isEqualTo(plan);
        }
    }

    @Test
    void publishesExplicitFullAccessAndPreservesTheInitialPolicyAcrossRoundTrips() {
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", "qwen-code").availableApprovalModes())
                .containsExactly("default", "auto-edit", "yolo");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).supported()).isTrue();
        var first = change("actor", "first", "yolo", 0);
        assertThat(first.approvalRevision()).isEqualTo(1);
        var summary = service.getWebShellSession(tenant, "actor", session);
        assertThat(summary.approvalMode()).isEqualTo("yolo");
        assertThat(summary.initialApprovalMode()).isEqualTo("default");
        assertThat(summary.approvalRevision()).isEqualTo(1);
        assertThat(summary.capabilities().actions()).isTrue();
        assertThat(summary.capabilities().foregroundShell()).isTrue();
        change("actor", "second", "auto-edit", 1);
        change("actor", "third", "default", 2);
        assertThat(store.requireSession(tenant, session).approvalMode()).isEqualTo("default");
        assertThat(service.listWebShellSessions(tenant, "actor", null, 100).data()).singleElement()
                .satisfies(row -> assertThat(row.approvalRevision()).isEqualTo(3));
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void changesLivePolicyWithoutRewritingTheAdmittedTurnOrPendingAction(boolean custom) throws Exception {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var admitted = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "live-turn", "digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        var turn = store.findTurn(tenant, session, admitted.turnId()).orElseThrow();
        jdbc.update("UPDATE ma_turn SET error_code = ?, retry_after = 1234 WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = ?", TurnExecutionStore.HARNESS_ACTION_PARKED, tenant, session, turn.turnId());
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,"
                + "domain,record_id,revision,gmt_create,record_kind,state,action_id,action_version,options_json)"
                + " VALUES (?,?,'action','action',1,1,'ACTION','requested','action',1,?)", tenant, session,
                "{\"expiresAt\":" + (System.currentTimeMillis() + 100_000) + "}");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).liveSupported()).isTrue();
        assertThat(change("actor", "live-change", "yolo", 0).approvalRevision()).isEqualTo(1);
        assertThat(change("actor", "live-change", "yolo", 0).replayed()).isTrue();
        assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId()))
                .isEqualTo(new WebShellApprovalSelection("default", 0));
        var unParked = store.findTurn(tenant, session, turn.turnId()).orElseThrow();
        assertThat(unParked.errorCode()).isNull();
        assertThat(unParked.retryAfter()).isNull();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_record WHERE tenant_id=? AND session_id=?"
                + " AND record_kind='ACTION'", String.class, tenant, session)).isEqualTo("requested");
        when(harness.supportsPlanMode()).thenReturn(true);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "plan-active", "yolo", 1, true)), "turn_active");
        assertCode(() -> change("actor", "live-stale", "default", 0), "approval_selection_conflict");
        change("actor", "live-tighten", "default", 1);
        assertThat(service.getWebShellSession(tenant, "actor", session).approvalMode()).isEqualTo("default");
    }

    @Test
    void aMatchingParkedCertificateAdmitsTheApprovalChangeAndUnparks() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        String turnId = parkedApprovalTurn();

        assertThat(change("actor", "parked-change", "yolo", 0).approvalRevision()).isEqualTo(1);

        var unParked = store.findTurn(tenant, session, turnId).orElseThrow();
        assertThat(unParked.errorCode()).isNull();
        assertThat(unParked.retryAfter()).isNull();
    }

    @Test
    void aMismatchedParkedCertificateStillRefusesTheApprovalChange() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        String turnId = parkedApprovalTurn();
        jdbc.update("UPDATE ma_session_head SET wake_seal_parked_approval_revision=99"
                + " WHERE tenant_id=? AND session_id=?", tenant, session);

        assertCode(() -> change("actor", "parked-mismatch", "yolo", 0), "session_context_busy");

        assertThat(store.findTurn(tenant, session, turnId).orElseThrow().errorCode())
                .isEqualTo(TurnExecutionStore.HARNESS_ACTION_PARKED);
    }

    @Test
    void aSecondLiveTurnKeepsTheParkedCertificateFromExemptingTheApprovalChange() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        String turnId = parkedApprovalTurn();
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                + "status,gmt_create,gmt_modified) VALUES (?,?,'second-turn','second-prompt','[]','digest2','RUNNING',0,0)",
                tenant, session);

        assertCode(() -> change("actor", "parked-second-turn", "yolo", 0), "session_context_busy");

        assertThat(store.findTurn(tenant, session, turnId).orElseThrow().errorCode())
                .isEqualTo(TurnExecutionStore.HARNESS_ACTION_PARKED);
    }

    @Test
    void aForeignRequestedActionKeepsTheParkedCertificateFromExemptingTheApprovalChange() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        String turnId = parkedApprovalTurn();
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,"
                + "domain,record_id,revision,gmt_create,record_kind,state,action_id,action_version,options_json,prompt_id)"
                + " VALUES (?,?,'action','action2',1,1,'ACTION','requested','action2',1,'{}','other-prompt')",
                tenant, session);

        assertCode(() -> change("actor", "parked-foreign-action", "yolo", 0), "session_context_busy");

        assertThat(store.findTurn(tenant, session, turnId).orElseThrow().errorCode())
                .isEqualTo(TurnExecutionStore.HARNESS_ACTION_PARKED);
    }

    @Test
    void aRulesCarryingChangeIsAdmittedOnAMatchingParkedCertificateAndUnparks() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        when(harness.supportsPermissionRules()).thenReturn(true);
        String turnId = parkedApprovalTurn();
        var rules = Map.of("allow", List.of("Read"), "ask", List.of("WebFetch(domain:example.com)"),
                "deny", List.of("mcp__private__*"));

        var changed = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "parked-rules", "default", 0, null, rules));

        assertThat(changed.approvalRevision()).isEqualTo(1);
        assertThat(changed.permissionRules()).isEqualTo(rules);
        var unParked = store.findTurn(tenant, session, turnId).orElseThrow();
        assertThat(unParked.errorCode()).isNull();
        assertThat(unParked.retryAfter()).isNull();
    }

    @Test
    void aRulesCarryingChangeOnAMismatchedParkedCertificateStillRefuses() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        when(harness.supportsPermissionRules()).thenReturn(true);
        parkedApprovalTurn();
        jdbc.update("UPDATE ma_session_head SET wake_seal_parked_approval_revision=99"
                + " WHERE tenant_id=? AND session_id=?", tenant, session);
        var rules = Map.of("allow", List.of("Read"), "ask", List.of("WebFetch(domain:example.com)"),
                "deny", List.of("mcp__private__*"));

        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "parked-rules-mismatch", "default", 0, null, rules)), "turn_active");
    }

    // S4 (#18149): a wake-started Turn's park has no Turn row to unpark, so
    // the change makes its head due for the wake scan instead.
    @Test
    void aWakeOwnedParkCertificateAdmitsTheApprovalChangeAndMakesItsWakeDue() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        wakeParkedApproval();
        long before = System.currentTimeMillis();

        assertThat(change("actor", "wake-parked-change", "yolo", 0).approvalRevision()).isEqualTo(1);

        assertThat(jdbc.queryForObject("SELECT wake_retry_at FROM ma_session_head WHERE tenant_id=? AND session_id=?",
                Long.class, tenant, session)).isLessThanOrEqualTo(before + 1_000);
    }

    @Test
    void aLiveTurnKeepsAWakeOwnedCertificateFromExemptingTheApprovalChange() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        long due = wakeParkedApproval();
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                + "status,gmt_create,gmt_modified) VALUES (?,?,'live-turn','live-prompt','[]','digest2','RUNNING',0,0)",
                tenant, session);

        assertCode(() -> change("actor", "wake-parked-live-turn", "yolo", 0), "session_context_busy");

        assertThat(jdbc.queryForObject("SELECT wake_retry_at FROM ma_session_head WHERE tenant_id=? AND session_id=?",
                Long.class, tenant, session)).isEqualTo(due);
    }

    private long wakeParkedApproval() {
        String prompt = "monitor-1:notify:1";
        long due = System.currentTimeMillis() + 100_000;
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head WHERE tenant_id=? AND session_id=?",
                Integer.class, tenant, session) == 0) {
            jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id, head_kind,"
                    + " state, writer_generation, journal_revision, committed_sequence, activation_epoch,"
                    + " compacted_through_revision, gmt_create, gmt_modified)"
                    + " VALUES (?,?,?,'MANAGED_SESSION','SEALED',1,1,1,0,0,0,0)", tenant, session, session);
        }
        jdbc.update("UPDATE ma_session_head SET state='SEALED', activation_phase='released',"
                + " journal_revision=1, wake_seal_revision=1, wake_head_revision=1, is_wake_pending=1,"
                + " wake_retry_at=?, wake_seal_parked_prompt_id=?, wake_seal_parked_until=?,"
                + " wake_seal_parked_approval_revision=0, wake_seal_parked_owner='wake'"
                + " WHERE tenant_id=? AND session_id=?",
                due, prompt, due, tenant, session);
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,"
                + "domain,record_id,revision,gmt_create,record_kind,state,action_id,action_version,options_json,prompt_id)"
                + " VALUES (?,?,'action','action',1,1,'ACTION','requested','action',1,?,?)",
                tenant, session, "{\"expiresAt\":" + due + "}", prompt);
        return due;
    }

    // A real parked seal through the production park guard: the head
    // certificate, the claimed Turn and the projected Action row all carry
    // the identities the guard joins, never a hand-written Turn error code.
    private String parkedApprovalTurn() {
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var admitted = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN",
                "park-turn", "digest-park", session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        String turnId = admitted.turnId();
        assertThat(store.claimTurn(tenant, session, turnId, "owner", java.time.Duration.ofMinutes(1))).isPresent();
        store.recordAdmission(tenant, session, turnId, "owner", "epoch-park", 0);
        String prompt = store.findTurn(tenant, session, turnId).orElseThrow().promptId();
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head WHERE tenant_id=? AND session_id=?",
                Integer.class, tenant, session) == 0) {
            jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id, head_kind,"
                    + " state, writer_generation, journal_revision, committed_sequence, activation_epoch,"
                    + " compacted_through_revision, gmt_create, gmt_modified)"
                    + " VALUES (?,?,?,'MANAGED_SESSION','SEALED',1,1,1,0,0,0,0)", tenant, session, session);
        }
        jdbc.update("UPDATE ma_session_head SET state='SEALED', activation_phase='released',"
                + " journal_revision=1, wake_seal_revision=1, wake_seal_parked_prompt_id=?,"
                + " wake_seal_parked_until=?, wake_seal_parked_approval_revision=0"
                + " WHERE tenant_id=? AND session_id=?",
                prompt, System.currentTimeMillis() + 100_000, tenant, session);
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,"
                + "domain,record_id,revision,gmt_create,record_kind,state,action_id,action_version,options_json,prompt_id)"
                + " VALUES (?,?,'action','action',1,1,'ACTION','requested','action',1,?,?)",
                tenant, session,
                "{\"expiresAt\":" + (System.currentTimeMillis() + 100_000) + "}", prompt);
        assertThat(store.parkTurnForAction(tenant, session, turnId, "owner")).isTrue();
        return turnId;
    }

    @Test
    void liveApprovalReadsRequireTheCurrentWriterAndReturnTheDurableSelection() {
        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String token = "live-approval-writer-token-0123456789";
        var grant = transaction().execute(status -> privateStore.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("ws", "writer", 60_000L)));
        var request = new AuthorizeLifecycleRequest("ws", "writer", grant.writerGeneration());
        var initial = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token, request));
        assertThat(initial).containsEntry("mode", "default").containsEntry("revision", 0L);
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        change("actor", "durable-live", "yolo", 0);
        var selected = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token, request));
        assertThat(selected).containsEntry("mode", "yolo").containsEntry("revision", 1L);
        assertCode(() -> transaction().execute(status -> privateStore.approvalSelection(tenant, session, token,
                new AuthorizeLifecycleRequest("ws", "writer", grant.writerGeneration() + 1))),
                "managed_session_writer_conflict");
        assertCode(() -> transaction().execute(status -> privateStore.approvalSelection(tenant, session, token,
                new AuthorizeLifecycleRequest("other", "writer", grant.writerGeneration()))),
                "managed_session_not_found");
    }

    @Test
    void liveApprovalReadsReturnTheSelectionForTheFilesV3Profile() throws Exception {
        session = customSession("hosted-workspace-files/3", "default");
        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String token = "live-approval-v3-writer-token-0123456789";
        var grant = transaction().execute(status -> privateStore.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("ws", "writer", 60_000L)));
        var request = new AuthorizeLifecycleRequest("ws", "writer", grant.writerGeneration());
        var initial = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token, request));
        assertThat(initial).containsEntry("mode", "default").containsEntry("revision", 0L);
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        change("actor", "durable-live-v3", "yolo", 0);
        var selected = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token, request));
        assertThat(selected).containsEntry("mode", "yolo").containsEntry("revision", 1L);
    }

    @Test
    void liveChangesStillRefuseCancellationAndRecovery() {
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "cancel-turn", "digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        for (String state : List.of("CANCELLING", "RECOVERY_BLOCKED")) {
            jdbc.update("UPDATE ma_turn SET status=? WHERE tenant_id=?", state, tenant);
            assertCode(() -> change("actor", "blocked-" + state, "yolo", 0), "session_context_busy");
        }
        for (String code : List.of(com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore.RUNTIME_RECOVERY_BLOCKED,
                com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore.WORKFLOW_RECOVERY_BLOCKED,
                com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore.HARNESS_RECOVERY_BLOCKED)) {
            jdbc.update("UPDATE ma_turn SET status='RUNNING', error_code=? WHERE tenant_id=?", code, tenant);
            assertCode(() -> change("actor", "blocked-" + code, "yolo", 0), "session_context_busy");
            assertThat(jdbc.queryForObject("SELECT approval_revision FROM ma_session WHERE tenant_id=? AND session_id=?",
                    Long.class, tenant, session)).isZero();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=?"
                    + " AND operation='SET_APPROVAL'", Integer.class, tenant)).isZero();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-files/1", "hosted-workspace-shell/1",
            "hosted-workspace-shell/3", "hosted-workspace-shell/4"})
    void persistsPlanIndependentlyAndFreezesItWithTheTurnPolicy(String profile) throws Exception {
        when(harness.supportsPlanMode()).thenReturn(true);
        session = customSession(profile, "default");
        var initial = store.requireSession(tenant, session);
        var enabled = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "enable-plan", "default", 0, true));
        assertThat(enabled.planMode()).isTrue();
        assertThat(enabled.approvalRevision()).isEqualTo(1);
        assertThat(service.getWebShellSession(tenant, "actor", session).planMode()).isTrue();
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).planModeSupported()).isTrue();
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", initial.agentId()).planModeSupported()).isTrue();
        assertThat(change("actor", "permission-only", "yolo", 1).planMode()).isTrue();
        assertThat(transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "enable-plan", "default", 0, true)).replayed()).isTrue();
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "stale", "default", 0, false)), "approval_selection_conflict");
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "make a plan"));
        var turn = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "plan-turn", "plan-digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        var prompt = store.findTurn(tenant, session, turn.turnId()).orElseThrow().promptId();
        assertThat(store.findTurnApprovalSelection(tenant, session, prompt)).isEqualTo(new WebShellApprovalSelection("yolo", 2, true));
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "active", "yolo", 2, false)), "turn_active");
        when(harness.supportsPlanMode()).thenReturn(false);
        assertThat(service.getWebShellSession(tenant, "actor", session).capabilities().workspaceTurns()).isFalse();
        when(harness.supportsPlanMode()).thenReturn(true);
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND turn_id=?", tenant, turn.turnId());
        assertThat(transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "manual-off", "yolo", 2, false)).planMode()).isFalse();
        assertThat(store.findTurnApprovalSelection(tenant, session, prompt).planMode()).isTrue();
        assertThat(store.requireSession(tenant, session).agentDefinitionDigest()).isEqualTo(initial.agentDefinitionDigest());
        assertThat(store.requireSession(tenant, session).approvalMode()).isEqualTo("default");
    }

    @Test
    void initializesPlanBeforeTheFirstTurnAndReservesARevisionForItsApprovalExit() {
        when(harness.supportsPlanMode()).thenReturn(true);
        var created = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "initial-plan",
                "qwen-code", null, null, null, List.of(new ApiModels.InputBlock("input_text", "plan this")),
                new WorkspaceSelection("ws", "."), "yolo", true));
        var turn = store.findTurn(tenant, created.sessionId(), created.turnId()).orElseThrow();
        assertThat(store.findTurnApprovalSelection(tenant, created.sessionId(), turn.promptId()))
                .isEqualTo(new WebShellApprovalSelection("yolo", 1, true));
        assertThat(service.getWebShellSession(tenant, "actor", created.sessionId()).planMode()).isTrue();
        jdbc.update("UPDATE ma_session SET selected_approval_mode='default',approval_revision=9007199254740990 WHERE tenant_id=? AND session_id=?", tenant, session);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "overflow-plan", "default", 9_007_199_254_740_990L, true)), "approval_selection_conflict");
        when(harness.supportsPlanMode()).thenReturn(false);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "unsupported-plan", "default", 9_007_199_254_740_990L, true)), "unsupported_feature");
    }

    @Test
    void supportsPublicPlanWithHooksMcpAndBothWhilePreservingLegacyMcpExclusion() throws Exception {
        when(harness.supportsPlanMode()).thenReturn(true);
        var filesHooksDef = defineWithPolicy("hosted-workspace-files/1", "default", true, false);
        var shellHooksDef = defineWithPolicy("hosted-workspace-shell/1", "default", true, false);
        var shellMcpDef = defineWithPolicy("hosted-workspace-shell/1", "default", false, true);
        var shellBothDef = defineWithPolicy("hosted-workspace-shell/1", "auto-edit", true, true);
        var shell3HooksDef = defineWithPolicy("hosted-workspace-shell/3", "default", true, false);
        var shell4BothDef = defineWithPolicy("hosted-workspace-shell/4", "auto-edit", true, true);
        var legacyMcpDef = defineWithPolicy("hosted-workspace-mcp/1", "default", false, true);

        for (var def : List.of(filesHooksDef, shellHooksDef, shellMcpDef, shellBothDef,
                shell3HooksDef, shell4BothDef)) {
            assertThat(service.queryWebShellSessionOptions(tenant, "actor", def.agentId()).planModeSupported()).isTrue();
            String createdId = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor",
                    "plan-create-" + def.agentId(), def.agentId(), null, null, null,
                    List.of(new ApiModels.InputBlock("input_text", "propose changes")),
                    new WorkspaceSelection("ws", "."), null, true)).sessionId();
            var createdSummary = service.getWebShellSession(tenant, "actor", createdId);
            assertThat(createdSummary.planMode()).isTrue();
            assertThat(createdSummary.planModeSupported()).isTrue();
            var approval = service.queryWebShellSessionApproval(tenant, "actor", createdId);
            assertThat(approval.planMode()).isTrue();
            assertThat(approval.planModeSupported()).isTrue();
            jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND session_id=?", tenant, createdId);
            var toggledOff = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor",
                    createdId, "plan-off-" + def.agentId(), approval.approvalMode(), approval.approvalRevision(), false));
            assertThat(toggledOff.planMode()).isFalse();
            assertThat(toggledOff.approvalRevision()).isEqualTo(approval.approvalRevision() + 1L);
            var ordinaryChanged = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor",
                    createdId, "mode-change-" + def.agentId(), "yolo", toggledOff.approvalRevision(), null));
            assertThat(ordinaryChanged.approvalMode()).isEqualTo("yolo");
            assertThat(ordinaryChanged.planMode()).isFalse();
            var toggledOn = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor",
                    createdId, "plan-on-" + def.agentId(), "yolo", ordinaryChanged.approvalRevision(), true));
            assertThat(toggledOn.planMode()).isTrue();
        }

        // Session-settings MCP on built-in shell/1 also stays Plan-capable.
        String mcpSettingsSession = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor",
                "mcp-settings-plan", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."))).sessionId();
        String settingsOperationId = UUID.randomUUID().toString();
        var settingsBody = new java.util.LinkedHashMap<String, Object>();
        settingsBody.put("kind", "hosted-mcp-settings");
        settingsBody.put("schemaVersion", 1);
        settingsBody.put("operationId", settingsOperationId);
        settingsBody.put("revision", 1);
        settingsBody.put("previousRecordRef", null);
        settingsBody.put("command", Map.of("operationId", settingsOperationId,
                "actorKey", "a".repeat(64), "action", "add", "serverId", "docs",
                "expectedRevision", 0,
                "server", Map.of("serverId", "docs", "serverRevision", 1,
                        "definitionDigest", "b".repeat(64))));
        settingsBody.put("servers", List.of(Map.of("serverId", "docs", "serverRevision", 1,
                "definitionDigest", "b".repeat(64), "state", "enabled")));
        byte[] settingsBytes = json.writeValueAsBytes(settingsBody);
        String resId = "mcp-settings-res-" + UUID.randomUUID();
        jdbc.update("INSERT INTO ma_resource (tenant_id,workspace_id,session_id,resource_id,kind,schema_version,"
                + "byte_length,sha256,storage_kind,inline_bytes,state,gmt_create)"
                + " VALUES (?,'ws',?,?,'managed-config_install',1,?,?,'MYSQL_INLINE',?,'REFERENCED',1)",
                tenant, mcpSettingsSession, resId, settingsBytes.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(settingsBytes), settingsBytes);
        jdbc.update("INSERT INTO ma_session_record (tenant_id,workspace_id,session_id,domain,record_id,revision,"
                + "record_resource_id,gmt_create,settled_at,record_kind,state)"
                + " VALUES (?,'ws',?,'config_install','hosted-mcp-settings',1,?,1,1,'DOMAIN','active')",
                tenant, mcpSettingsSession, resId);
        assertThat(com.alibaba.qwen.code.managedagent.persistence.ManagedMcpSettings.find(
                jdbc, tenant, mcpSettingsSession)).isNotNull();
        assertThat(service.getWebShellSession(tenant, "actor", mcpSettingsSession).planModeSupported()).isTrue();
        var toggled = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor",
                mcpSettingsSession, "mcp-settings-plan-on", "default", 0, true));
        assertThat(toggled.planMode()).isTrue();
        assertThat(toggled.approvalRevision()).isEqualTo(1L);

        // Idle READY Hook/MCP runtime owners must not block toggling Plan mode, while
        // in-flight RELEASING or ordinary Turn runtimes still refuse.
        for (String ownerId : List.of("mcp-" + "1".repeat(64), "extensions-components-" + "2".repeat(64),
                "hooks-activation-" + "3".repeat(64))) {
            jdbc.update("DELETE FROM ma_runtime_session WHERE tenant_id=? AND harness_session_id=?",
                    tenant, mcpSettingsSession);
            jdbc.update("INSERT INTO ma_runtime_session (scope_id,runtime_session_id,tenant_id,workspace_id,"
                    + "workspace_generation,canonical_cwd,capability_digest,isolation_class,harness_session_id,"
                    + "turn_kind,binding_id,runtime_generation,session_state,record_version,last_active_at)"
                    + " VALUES (?,?,?,'ws','1','.','cap','standard',?,'shell','binding-1',1,'READY',1,0)",
                    ("scope-" + ownerId.substring(0, 16)).getBytes(java.nio.charset.StandardCharsets.UTF_8),
                    ownerId, tenant, mcpSettingsSession);
            long rev = service.queryWebShellSessionApproval(tenant, "actor", mcpSettingsSession).approvalRevision();
            boolean nextPlan = !service.getWebShellSession(tenant, "actor", mcpSettingsSession).planMode();
            var changed = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor",
                    mcpSettingsSession, "owner-" + ownerId, "default", rev, nextPlan));
            assertThat(changed.planMode()).isEqualTo(nextPlan);
        }
        long currentRev = service.queryWebShellSessionApproval(tenant, "actor", mcpSettingsSession).approvalRevision();
        jdbc.update("UPDATE ma_runtime_session SET session_state='RELEASING' WHERE tenant_id=? AND harness_session_id=?",
                tenant, mcpSettingsSession);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor",
                mcpSettingsSession, "releasing-owner", "default", currentRev, true)), "session_context_busy");
        jdbc.update("UPDATE ma_runtime_session SET runtime_session_id='rt-ordinary-turn', session_state='READY'"
                + " WHERE tenant_id=? AND harness_session_id=?", tenant, mcpSettingsSession);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor",
                mcpSettingsSession, "ordinary-turn-owner", "default", currentRev, true)), "session_context_busy");
        jdbc.update("DELETE FROM ma_runtime_session WHERE tenant_id=? AND harness_session_id=?",
                tenant, mcpSettingsSession);

        // Cleanly idle-suspended (SEALED) Session with a parked READY mcp-* owner allows toggling Plan,
        // while an unreleased hooks-activation-* row on a SEALED head stays refused.
        session = mcpSettingsSession;
        sealCleanIdleSuspension("mcp-seal-writer-token-0123456789012", true);
        jdbc.update("INSERT INTO ma_runtime_session (scope_id,runtime_session_id,tenant_id,workspace_id,"
                + "workspace_generation,canonical_cwd,capability_digest,isolation_class,harness_session_id,"
                + "turn_kind,binding_id,runtime_generation,session_state,record_version,last_active_at)"
                + " VALUES (?,?,?,'ws','1','.','cap','standard',?,'shell','binding-1',1,'READY',1,0)",
                ("scope-sealed-mcp").getBytes(java.nio.charset.StandardCharsets.UTF_8),
                "mcp-" + "4".repeat(64), tenant, mcpSettingsSession);
        var sealedPlan = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor",
                mcpSettingsSession, "sealed-mcp-plan", "default", currentRev, true));
        assertThat(sealedPlan.planMode()).isTrue();
        jdbc.update("UPDATE ma_runtime_session SET runtime_session_id=? WHERE tenant_id=? AND harness_session_id=?",
                "hooks-activation-" + "5".repeat(64), tenant, mcpSettingsSession);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor",
                mcpSettingsSession, "sealed-activation-hook", "default", sealedPlan.approvalRevision(), false)),
                "session_context_busy");

        // Legacy hosted-workspace-mcp/1 remains outside approval selection and Plan mode.
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", legacyMcpDef.agentId()).planModeSupported())
                .isFalse();
        assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(tenant, "actor",
                "legacy-mcp-plan", legacyMcpDef.agentId(), null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "default", true)), "unsupported_feature");
        String legacyMcpSession = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor",
                "legacy-mcp-session", legacyMcpDef.agentId(), null, null, null, List.of(),
                new WorkspaceSelection("ws", "."))).sessionId();
        assertThat(service.getWebShellSession(tenant, "actor", legacyMcpSession).planModeSupported()).isFalse();
        var legacyApproval = service.queryWebShellSessionApproval(tenant, "actor", legacyMcpSession);
        assertThat(legacyApproval.planModeSupported()).isFalse();
    }

    private JdbcManagedAgentDefinitionStore.DefinitionRevision defineWithPolicy(
            String profile, String mode, boolean hooks, boolean mcp) throws Exception {
        String agent = "agent_" + UUID.randomUUID().toString().replace("-", "");
        var content = new java.util.LinkedHashMap<String, Object>();
        content.put("model", Map.of());
        content.put("instructions", "Review the project");
        content.put("tools", List.of(Map.of("type", "hosted_profile", "profile", profile)));
        content.put("permission_policy", Map.of("approval_mode", mode));
        if (hooks) {
            content.put("hook_catalog", Map.of("catalog_id", "review", "catalog_revision", 1,
                    "definition_digest", "a".repeat(64)));
        }
        if (mcp) {
            content.put("mcp_servers", List.of(Map.of("server_id", "docs", "server_revision", 1,
                    "definition_digest", "b".repeat(64))));
        }
        String body = json.writeValueAsString(content);
        String digest = new RequestDigests().digest(content);
        return definitions.create(tenant, "definition-" + agent, digest, agent, digest.substring(7), body, 1).revision();
    }

    @Test
    void explicitlyCreatesFullAccessAndCanReturnToAskingWithoutChangingInitialPolicy() {
        var created = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "full-access",
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."), "yolo"));
        assertThat(store.requireSession(tenant, created.sessionId()).approvalMode()).isEqualTo("yolo");
        transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", created.sessionId(),
                "ask", "default", 0));
        var summary = service.getWebShellSession(tenant, "actor", created.sessionId());
        assertThat(summary.approvalMode()).isEqualTo("default");
        assertThat(summary.initialApprovalMode()).isEqualTo("yolo");
        assertThat(summary.capabilities().actions()).isTrue();
        when(harness.supportsApprovalSelection()).thenReturn(false);
        assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "old-host",
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."), "yolo")), "unsupported_approval_mode");
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void receiptsDoNotChangeTheSelectionAgainAndRequireCurrentOwnerAndOperator(boolean custom) throws Exception {
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        var first = change("actor", "first", "yolo", 0);
        change("actor", "second", "auto-edit", 1);
        when(harness.supportsApprovalSelection()).thenReturn(false);
        assertThat(change("actor", "first", "yolo", 0))
                .isEqualTo(new WebShellApprovalChangeResult(session, "yolo", first.approvalRevision(), true));
        assertThat(service.getWebShellSession(tenant, "actor", session).approvalMode()).isEqualTo("auto-edit");
        assertCode(() -> change("actor", "first", "default", 0), "idempotency_conflict");
        grant("operator", "OPERATOR");
        assertCode(() -> change("operator", "other", "yolo", 2), "session_operation_forbidden");
        grant("operator", "OWNER");
        assertCode(() -> change("operator", "other", "yolo", 2), "session_operation_forbidden");
        grant("actor", "READER");
        assertCode(() -> change("actor", "first", "yolo", 0), "session_operation_forbidden");
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id=? AND actor_id=?", tenant, "actor");
        assertCode(() -> change("actor", "first", "yolo", 0), "session_not_found");
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void snapshotsBothTheFirstAndLaterTurnsAndNeverRewritesOldSnapshots(boolean custom) throws Exception {
        String agent = "qwen-code";
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
            agent = define("hosted-workspace-shell/1", "auto-edit").agentId();
        }
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        String initialAgent = agent;
        var initial = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "with-input",
                initialAgent, null, null, null, List.of(new ApiModels.InputBlock("input_text", "hello")),
                new WorkspaceSelection("ws", "."), "auto-edit"));
        String firstPrompt = store.findTurn(tenant, initial.sessionId(), initial.turnId()).orElseThrow().promptId();
        assertThat(store.findTurnApprovalSelection(tenant, initial.sessionId(), firstPrompt))
                .isEqualTo(new WebShellApprovalSelection("auto-edit", 0));
        change("actor", "yolo", "yolo", 0);
        var turn = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "turn-a", "digest-a",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        String prompt = store.findTurn(tenant, session, turn.turnId()).orElseThrow().promptId();
        assertThat(store.findTurnApprovalSelection(tenant, session, prompt)).isEqualTo(new WebShellApprovalSelection("yolo", 1));
        assertCode(() -> change("actor", "busy", "default", 1), "turn_active");
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND turn_id=?", tenant, turn.turnId());
        change("actor", "auto", "auto-edit", 1);
        assertThat(store.findTurnApprovalSelection(tenant, session, prompt)).isEqualTo(new WebShellApprovalSelection("yolo", 1));
        assertThat(transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "turn-a", "digest-a",
                session, input, SubmitHarnessTurn.computePayloadDigest(input))).replayed()).isTrue();
    }

    @Test
    void rejectsUnknownModesAndAMalformedBuiltInDefinitionPin() {
        assertCode(() -> change("actor", "invalid", "auto", 0), "unsupported_approval_mode");
        jdbc.update("UPDATE ma_session SET agent_definition_digest=? WHERE tenant_id=? AND session_id=?", "a".repeat(64), tenant, session);
        assertCode(() -> change("actor", "custom", "yolo", 0), "unsupported_feature");
        assertThat(service.getWebShellSession(tenant, "actor", session).capabilities().approvalModeChange()).isFalse();
    }

    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-files/1", "hosted-workspace-shell/1",
            "hosted-workspace-files/3"})
    void changesStoredDefinitionSessionsWithoutChangingTheirInitialIdentityOrCreationOptions(String profile) throws Exception {
        session = customSession(profile, "default");
        var initial = store.requireSession(tenant, session);
        var content = definitions.pinnedContent(initial);
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", initial.agentId()).availableApprovalModes())
                .containsExactly("default");
        var options = service.queryWebShellSessionApproval(tenant, "actor", session);
        assertThat(options.supported()).isTrue();
        assertThat(options.availableApprovalModes()).containsExactly("default", "auto-edit", "yolo");
        assertCode(() -> transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "override-create",
                initial.agentId(), null, null, null, List.of(), new WorkspaceSelection("ws", "."), "yolo")), "unsupported_approval_mode");
        int revision = 0;
        for (String mode : List.of("yolo", "auto-edit", "default")) {
            assertThat(change("actor", "mode-" + mode, mode, revision).approvalRevision()).isEqualTo(++revision);
            var summary = service.getWebShellSession(tenant, "actor", session);
            assertThat(summary.approvalMode()).isEqualTo(mode);
            assertThat(summary.initialApprovalMode()).isEqualTo("default");
            assertThat(summary.approvalRevision()).isEqualTo(revision);
            assertThat(summary.capabilities().approvalModeChange()).isTrue();
            assertThat(summary.capabilities().actions()).isTrue();
            assertThat(service.listWebShellSessions(tenant, "actor", null, 100).data())
                    .filteredOn(row -> row.sessionId().equals(session)).singleElement()
                    .satisfies(row -> assertThat(row.approvalMode()).isEqualTo(mode));
        }
        var retained = store.requireSession(tenant, session);
        assertThat(retained.agentRevision()).isEqualTo(initial.agentRevision());
        assertThat(retained.agentDefinitionDigest()).isEqualTo(initial.agentDefinitionDigest());
        assertThat(retained.approvalMode()).isEqualTo(initial.approvalMode());
        assertThat(definitions.pinnedContent(retained)).isEqualTo(content);
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", initial.agentId()).availableApprovalModes())
                .containsExactly("default");
    }

    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-files/3", "hosted-workspace-files/4",
            "hosted-workspace-shell/4"})
    void snapshotsTheApprovalSelectionOnTurnsOfTheNewProfileVersions(String profile) throws Exception {
        session = customSession(profile, "default");
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var turn = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "new-profile",
                "digest", session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        String prompt = store.findTurn(tenant, session, turn.turnId()).orElseThrow().promptId();
        assertThat(store.findTurnApprovalSelection(tenant, session, prompt))
                .isEqualTo(new WebShellApprovalSelection("default", 0));
    }

    @ParameterizedTest
    @CsvSource({"hosted-workspace-files/1,true", "hosted-workspace-shell/1,true",
            "hosted-workspace-files/3,false"})
    void keepsPlanModeOnlyOnTheProfilesThatDeclareIt(String profile, boolean planMode) throws Exception {
        session = customSession(profile, "default");
        var stored = store.requireSession(tenant, session);
        when(harness.supportsPlanMode()).thenReturn(true);
        assertThat(store.supportsPlanMode(stored)).isEqualTo(planMode);
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", stored.agentId()).planModeSupported())
                .isEqualTo(planMode);
    }

    @Test
    void childCreationKeepsTheStoredDefinitionInitialPolicyAfterParentSelection() throws Exception {
        session = customSession("hosted-workspace-files/1", "default");
        var parent = store.requireSession(tenant, session);
        change("actor", "parent-yolo", "yolo", 0);
        var created = transaction().execute(status -> service.createChildSession(tenant, session,
                "child-policy-inheritance", "Review", "Review the project"));
        var child = store.requireSession(tenant, created.sessionId());
        assertThat(child.approvalMode()).isEqualTo("default");
        assertThat(child.agentId()).isEqualTo(parent.agentId());
        assertThat(child.agentRevision()).isEqualTo(parent.agentRevision());
        assertThat(child.agentDefinitionDigest()).isEqualTo(parent.agentDefinitionDigest());
        assertThat(definitions.pinnedContent(child)).isEqualTo(definitions.pinnedContent(parent));
        assertThat(store.findApprovalSelections(tenant, List.of(child.sessionId())).get(child.sessionId()))
                .isEqualTo(new WebShellApprovalSelection("default", 0));
        assertThat(jdbc.queryForObject("SELECT selected_approval_mode FROM ma_session WHERE tenant_id=? AND session_id=?",
                String.class, tenant, child.sessionId())).isNull();
        var turn = store.findTurn(tenant, child.sessionId(), created.turnId()).orElseThrow();
        assertThat(store.findTurnApprovalSelection(tenant, child.sessionId(), turn.promptId()))
                .isEqualTo(new WebShellApprovalSelection("default", 0));
        assertThat(store.findApprovalSelections(tenant, List.of(session)).get(session))
                .isEqualTo(new WebShellApprovalSelection("yolo", 1));
    }

    @ParameterizedTest
    @CsvSource({"false,false", "true,false", "false,true", "true,true"})
    void requiresBothCapabilitiesForCustomChangesInsideTheStore(boolean generic, boolean custom) throws Exception {
        session = customSession("hosted-workspace-shell/1", "default");
        when(harness.supportsApprovalSelection()).thenReturn(generic);
        when(harness.supportsAgentDefinitionApprovalSelection()).thenReturn(custom);
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).supported()).isEqualTo(generic && custom);
        if (generic && custom) {
            assertThat(change("actor", "selected", "yolo", 0).approvalRevision()).isEqualTo(1);
        } else {
            assertCode(() -> change("actor", "selected", "yolo", 0), "unsupported_feature");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND operation='SET_APPROVAL'",
                    Integer.class, tenant)).isZero();
        }
    }

    @Test
    void initialYoloFilesCanAskAndRetainTheirSelectionWhenCustomCapabilityDisappears() throws Exception {
        session = customSession("hosted-workspace-files/1", "yolo");
        assertThat(service.getWebShellSession(tenant, "actor", session).capabilities().actions()).isTrue();
        change("actor", "asking", "default", 0);
        var summary = service.getWebShellSession(tenant, "actor", session);
        assertThat(summary.approvalMode()).isEqualTo("default");
        assertThat(summary.initialApprovalMode()).isEqualTo("yolo");
        assertThat(summary.capabilities().actions()).isTrue();
        assertThat(summary.capabilities().workspaceTurns()).isTrue();
        when(harness.supportsAgentDefinitionApprovalSelection()).thenReturn(false);
        var unsupported = service.getWebShellSession(tenant, "actor", session);
        assertThat(unsupported.approvalMode()).isEqualTo("default");
        assertThat(unsupported.approvalRevision()).isEqualTo(1);
        assertThat(unsupported.capabilities().approvalModeChange()).isFalse();
        assertThat(unsupported.capabilities().workspaceTurns()).isFalse();
        assertThat(unsupported.capabilities().cwdChange()).isFalse();
        assertThat(unsupported.capabilities().actions()).isTrue();
        assertThat(change("actor", "asking", "default", 0).replayed()).isTrue();
    }

    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-files/2", "hosted-workspace-read/1"})
    void storedDefinitionsWithOtherProfilesRemainFixed(String profile) throws Exception {
        session = customSession(profile, "default");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).supported()).isFalse();
        assertCode(() -> change("actor", "selected", "yolo", 0), "unsupported_feature");
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var admitted = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "turn-other", "digest-other",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        var turn = store.findTurn(tenant, session, admitted.turnId()).orElseThrow();
        assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId())).isNull();
    }

    @Test
    void completedCustomCreationAndSubmitReplayDoNotAcquireExecutionAfterASelection() throws Exception {
        when(harness.isAvailable()).thenReturn(true);
        var definition = define("hosted-workspace-shell/1", "default");
        var input = List.of(new ApiModels.InputBlock("input_text", "hello"));
        var created = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "legacy-create",
                definition.agentId(), null, null, null, input, new WorkspaceSelection("ws", ".")));
        session = created.sessionId();
        jdbc.update("UPDATE ma_turn SET status='COMPLETED',approval_mode=NULL,approval_revision=NULL,is_plan_enabled=NULL WHERE tenant_id=? AND session_id=?",
                tenant, session);
        var submitted = transaction().execute(status -> service.submitTurn(tenant, "actor", "legacy-submit", session, input));
        jdbc.update("UPDATE ma_turn SET status='COMPLETED',approval_mode=NULL,approval_revision=NULL,is_plan_enabled=NULL WHERE tenant_id=? AND session_id=?",
                tenant, session);
        change("actor", "new-policy", "yolo", 0);
        assertThat(transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "legacy-create",
                definition.agentId(), null, null, null, input, new WorkspaceSelection("ws", "."))).replayed()).isTrue();
        assertThat(transaction().execute(status -> service.submitTurn(tenant, "actor", "legacy-submit", session, input)).replayed()).isTrue();
        for (String turnId : List.of(created.turnId(), submitted.turnId())) {
            var claimed = transaction().execute(status -> store.claimTurn(tenant, session, turnId, "dispatcher", java.time.Duration.ofSeconds(30)));
            assertThat(claimed).isEmpty();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void fallsBackForLegacyTurnsOnlyBeforeAnyPolicyOverride(boolean custom) throws Exception {
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var admitted = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "legacy", "legacy-digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        var turn = store.findTurn(tenant, session, admitted.turnId()).orElseThrow();
        jdbc.update("UPDATE ma_turn SET approval_mode=NULL, approval_revision=NULL, is_plan_enabled=NULL, status='COMPLETED'"
                + " WHERE tenant_id=? AND turn_id=?", tenant, admitted.turnId());
        assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId()))
                .isNull();
        assertThat(store.requireSession(tenant, session).approvalMode()).isEqualTo("default");
        change("actor", "selected", "yolo", 0);
        assertCode(() -> store.findTurnApprovalSelection(tenant, session, turn.promptId()), "approval_snapshot_missing");
    }

    @ParameterizedTest
    @CsvSource({"true,false,false", "false,false,false", "true,true,false", "false,true,false",
            "true,false,true", "false,false,true", "true,true,true", "false,true,true"})
    void serializesTurnAdmissionAndPolicyChangeUnderTheSessionLock(boolean changeFirst, boolean custom, boolean live) throws Exception {
        when(harness.supportsLiveApprovalSelection()).thenReturn(live);
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        CountDownLatch held = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var first = executor.submit(() -> transaction().execute(status -> {
                String result;
                if (changeFirst) {
                    service.changeWebShellSessionApproval(tenant, "actor", session, "race", "yolo", 0);
                    result = "changed";
                } else {
                    result = store.insertTurnCommand(tenant, "SUBMIT_TURN", "race-turn", "race-digest",
                            session, input, SubmitHarnessTurn.computePayloadDigest(input)).turnId();
                }
                held.countDown();
                try {
                    if (!release.await(10, TimeUnit.SECONDS)) {
                        throw new IllegalStateException("The test did not release the Session transaction");
                    }
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
                return result;
            }));
            try {
                assertThat(held.await(10, TimeUnit.SECONDS)).isTrue();
                var second = executor.submit(() -> {
                    if (changeFirst) {
                        return transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "race-turn", "race-digest",
                                session, input, SubmitHarnessTurn.computePayloadDigest(input)).turnId());
                    }
                    try {
                        change("actor", "race", "yolo", 0);
                        return "changed";
                    } catch (ManagedAgentException conflict) {
                        return conflict.getCode();
                    }
                });
                release.countDown();
                String initial = first.get(10, TimeUnit.SECONDS);
                String after = second.get(10, TimeUnit.SECONDS);
                if (!changeFirst) {
                    assertThat(after).isEqualTo(live ? "changed" : "turn_active");
                }
                var turn = store.findTurn(tenant, session, changeFirst ? after : initial).orElseThrow();
                assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId()))
                        .isEqualTo(new WebShellApprovalSelection(changeFirst ? "yolo" : "default", changeFirst ? 1 : 0));
            } finally {
                release.countDown();
            }
        }
    }

    @ParameterizedTest
    @CsvSource({"false,false", "true,false", "false,true", "true,true"})
    void concurrentChangesCommitOnlyOnceFromAnEarlierSnapshot(boolean custom, boolean sameKey) throws Exception {
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        CountDownLatch snapshots = new CountDownLatch(2);
        AtomicInteger replays = new AtomicInteger();
        try (var executor = Executors.newFixedThreadPool(2)) {
            Callable<String> call = () -> {
                try {
                    return transaction().execute(status -> {
                        assertThat(jdbc.queryForObject("SELECT approval_revision FROM ma_session WHERE tenant_id=? AND session_id=?",
                                Long.class, tenant, session)).isZero();
                        snapshots.countDown();
                        try {
                            assertThat(snapshots.await(10, TimeUnit.SECONDS)).isTrue();
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                            throw new IllegalStateException(interrupted);
                        }
                        var result = change("actor", sameKey ? "same-key" : UUID.randomUUID().toString(), "yolo", 0);
                        if (result.replayed()) {
                            replays.incrementAndGet();
                        }
                        return Long.toString(result.approvalRevision());
                    });
                } catch (ManagedAgentException conflict) {
                    return conflict.getCode();
                }
            };
            var first = executor.submit(call);
            var second = executor.submit(call);
            assertThat(List.of(first.get(20, TimeUnit.SECONDS), second.get(20, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder("1", sameKey ? "1" : "approval_selection_conflict");
        }
        assertThat(replays.get()).isEqualTo(sameKey ? 1 : 0);
        assertThat(jdbc.queryForObject("SELECT approval_revision FROM ma_session WHERE tenant_id=? AND session_id=?",
                Long.class, tenant, session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND session_id=? AND operation='SET_APPROVAL'",
                Integer.class, tenant, session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id=? AND session_id=? AND event_type='session.approval.changed'",
                Integer.class, tenant, session)).isEqualTo(1);
    }

    @Test
    void concurrentChangesToDifferentSessionsDoNotGapLockMissingReceipts() throws Exception {
        String other = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "other-session",
                "qwen-code", null, null, null, List.of(), new WorkspaceSelection("ws", "."))).sessionId();
        var targets = List.of(session, other);
        var bounds = new ArrayList<String>();
        bounds.add("0".repeat(64));
        bounds.addAll(jdbc.queryForList("SELECT receipt_key FROM ma_request_receipt ORDER BY receipt_key", String.class));
        bounds.add("f".repeat(64));
        BigInteger width = BigInteger.ZERO;
        int gap = 1;
        for (int i = 1; i < bounds.size(); i++) {
            var candidate = new BigInteger(bounds.get(i), 16).subtract(new BigInteger(bounds.get(i - 1), 16));
            if (candidate.compareTo(width) > 0) {
                width = candidate;
                gap = i;
            }
        }
        String lower = bounds.get(gap - 1);
        String upper = bounds.get(gap);
        var keys = new ArrayList<String>();
        for (String target : targets) {
            String scope = com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key("SET_APPROVAL", target, "actor");
            keys.add(IntStream.range(0, bounds.size() * 100).mapToObj(i -> "parallel-receipt-" + i).filter(key -> {
                String hash = com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.receiptKey(
                        com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace.SESSION_COMMAND,
                        tenant, com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope.ACTOR, scope, key);
                return hash.compareTo(lower) > 0 && hash.compareTo(upper) < 0;
            }).findFirst().orElseThrow());
        }
        CountDownLatch ready = new CountDownLatch(2);
        var arrived = ConcurrentHashMap.<Long>newKeySet();
        Runnable synchronize = () -> {
            if (arrived.add(Thread.currentThread().threadId())) {
                ready.countDown();
                try {
                    assertThat(ready.await(10, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
            }
        };
        var observed = spy(jdbc);
        doAnswer(call -> {
            List<?> rows = (List<?>) call.callRealMethod();
            if (call.getArgument(0, String.class).contains("FROM ma_request_receipt WHERE receipt_key") && rows.isEmpty()) {
                synchronize.run();
            }
            return rows;
        }).when(observed).query(anyString(), org.mockito.ArgumentMatchers.<RowMapper<Object>>any(), any(Object[].class));
        doAnswer(call -> {
            if (call.getArgument(0, String.class).startsWith("INSERT INTO ma_request_receipt")) {
                synchronize.run();
            }
            return call.callRealMethod();
        }).when(observed).update(anyString(), any(Object[].class));
        VerificationFixtures.setAgentStoreField(store, "jdbc", observed);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var futures = IntStream.range(0, 2).mapToObj(i -> executor.submit(() -> transaction().execute(status ->
                    service.changeWebShellSessionApproval(tenant, "actor", targets.get(i), keys.get(i), "yolo", 0)))).toList();
            for (var future : futures) {
                assertThat(future.get(20, TimeUnit.SECONDS).approvalRevision()).isEqualTo(1);
            }
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND operation='SET_APPROVAL' AND state='COMPLETED'",
                Integer.class, tenant)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND operation='SET_APPROVAL' AND state='PENDING'",
                Integer.class, tenant)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id=? AND event_type='session.approval.changed'",
                Integer.class, tenant)).isEqualTo(2);
    }

    @ParameterizedTest
    @CsvSource({"reader,false", "stranger,false", "protocol,false", "revision,false", "approval,false", "recovery,false",
            "turn-recovery,false", "cwd,false", "closed,false", "reader,true", "stranger,true", "protocol,true",
            "revision,true", "approval,true", "recovery,true", "turn-recovery,true", "cwd,true", "closed,true"})
    void refusesUnpublishedUnauthorizedOrBusyChangesWithoutAReceipt(String shape, boolean custom) throws Exception {
        if (custom) {
            session = customSession("hosted-workspace-shell/1", "default");
        }
        grant("reader", "READER");
        String actor = shape.equals("reader") ? "reader" : shape.equals("stranger") ? "stranger" : "actor";
        if (shape.equals("protocol")) {
            when(harness.supportsApprovalSelection()).thenReturn(false);
        }
        if (shape.equals("approval")) {
            jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,"
                    + "domain,record_id,revision,gmt_create,record_kind,state,action_id,action_version,options_json)"
                    + " VALUES (?,?,'action','action',1,1,'ACTION','requested','action',1,?)", tenant, session,
                    "{\"expiresAt\":" + (System.currentTimeMillis() + 100_000) + "}");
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
            case "revision" -> "approval_selection_conflict";
            case "approval" -> "turn_active";
            case "closed" -> "session_state_conflict";
            default -> "session_context_busy";
        };
        assertCode(() -> change(actor, "refused", "yolo",
                shape.equals("revision") ? 1 : 0), expected);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=? AND operation='SET_APPROVAL'",
                Integer.class, tenant)).isZero();
        assertThat(store.findApprovalSelections(tenant, List.of(session)).get(session))
                .isEqualTo(new WebShellApprovalSelection("default", 0));
    }

    private ManagedAgentStore store() {
        var properties = new ManagedAgentProperties();
        properties.setDefinitionToolProfiles(List.of("hosted-workspace-files/1", "hosted-workspace-shell/1",
                "hosted-workspace-shell/3", "hosted-workspace-shell/4", "hosted-workspace-files/2",
                "hosted-workspace-files/3", "hosted-workspace-files/4", "hosted-workspace-mcp/1",
                "hosted-workspace-read/1"));
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp")));
        var result = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), definitions, null);
        return result;
    }

    @Test
    void persistsRulesWithOneRevisionSnapshotsTurnsAndReplaysTheOriginalPolicy() {
        when(harness.supportsPermissionRules()).thenReturn(true);
        when(harness.supportsAutoApproval()).thenReturn(true);
        var rules = Map.of("allow", List.of("Read", "Bash(npm test*)"), "ask", List.of("WebFetch(domain:example.com)"),
                "deny", List.of("mcp__private__*"));
        var options = service.queryWebShellSessionApproval(tenant, "actor", session);
        assertThat(options.permissionRulesSupported()).isTrue();
        assertThat(options.availableApprovalModes()).contains("auto");
        assertThat(service.queryWebShellSessionOptions(tenant, "actor", "qwen-code").availableApprovalModes()).doesNotContain("auto");
        var first = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "rules", "auto", 0, null, rules));
        assertThat(first.permissionRules()).isEqualTo(rules);
        assertThat(first.approvalRevision()).isEqualTo(1);
        assertThat(change("actor", "mode-preserves-rules", "yolo", 1).permissionRules()).isEqualTo(rules);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var admission = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "rule-turn", "digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        var turn = store.findTurn(tenant, session, admission.turnId()).orElseThrow();
        assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId()))
                .isEqualTo(new WebShellApprovalSelection("yolo", 2, false, rules));
        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND session_id=?", tenant, session);
        var empty = Map.of("allow", List.<String>of(), "ask", List.<String>of(), "deny", List.<String>of());
        var cleared = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "clear-rules", "default", 2, null, empty));
        assertThat(cleared.permissionRules()).isNull();
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).permissionRules()).isNull();
        assertThat(jdbc.queryForObject("SELECT permission_rules_json FROM ma_session WHERE tenant_id=? AND session_id=?",
                String.class, tenant, session)).isNull();
        var replay = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "rules", "auto", 0, null, rules));
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.approvalRevision()).isEqualTo(1);
        assertThat(replay.permissionRules()).isEqualTo(rules);
        assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId()).permissionRules()).isEqualTo(rules);
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "rules", "auto", 0, null, empty)), "idempotency_conflict");
    }

    @Test
    void rulesRequireCapabilityAndIdleStateAndRemainReadableAfterCapabilityLoss() {
        var rules = Map.of("allow", List.of("Read"), "ask", List.<String>of(), "deny", List.of("Bash(rm *)"));
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "unsupported-rules", "default", 0, null, rules)), "unsupported_feature");
        when(harness.supportsPermissionRules()).thenReturn(true);
        when(harness.supportsLiveApprovalSelection()).thenReturn(true);
        transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "stored-rules", "default", 0, null, rules));
        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String token = "rules-writer-token-01234567890123456789";
        var grant = transaction().execute(status -> privateStore.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("ws", "writer", 60_000L)));
        var selected = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token,
                new AuthorizeLifecycleRequest("ws", "writer", grant.writerGeneration())));
        assertThat(selected).containsEntry("permissionRules", rules).containsEntry("revision", 1L);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "rule-turn", "digest",
                session, input, SubmitHarnessTurn.computePayloadDigest(input)));
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                "active-rules", "default", 1, null, rules)), "turn_active");
        assertThat(change("actor", "live-mode", "yolo", 1).permissionRules()).isEqualTo(rules);
        when(harness.supportsPermissionRules()).thenReturn(false);
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).permissionRules()).isEqualTo(rules);
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).permissionRulesSupported()).isFalse();
        assertThat(service.getWebShellSession(tenant, "actor", session).capabilities().workspaceTurns()).isFalse();
    }

    @Test
    void rejectsUnsupportedRulePredicatesAndUnnegotiatedClassifierApproval() {
        when(harness.supportsPermissionRules()).thenReturn(true);
        for (String invalid : List.of("Read(/tmp/**)", "Skill(name:build)", "Read()", " Bash(*)", "Bash(*)\n")) {
            assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor", session,
                    "invalid-" + invalid, "default", 0, null,
                    Map.of("allow", List.of(invalid), "ask", List.of(), "deny", List.of()))), "invalid_permission_rules");
        }
        assertUnsupportedMode(() -> change("actor", "auto-unsupported", "auto", 0),
                List.of("default", "auto-edit", "yolo"));
        when(harness.supportsAutoApproval()).thenReturn(true);
        assertThat(change("actor", "auto", "auto", 0).approvalMode()).isEqualTo("auto");
        when(harness.supportsAutoApproval()).thenReturn(false);
        assertThat(service.getWebShellSession(tenant, "actor", session).capabilities().workspaceTurns()).isFalse();
        // Readback keeps the withdrawn effective mode listed for the WebShell selector; change still refuses it.
        assertUnsupportedMode(() -> change("actor", "auto-withdrawn", "auto", 1),
                List.of("default", "auto-edit", "yolo"));
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).approvalMode()).isEqualTo("auto");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).availableApprovalModes())
                .containsExactly("default", "auto", "auto-edit", "yolo");
    }

    @Test
    void admitsAndReadsBackExpandedAllowRulesAndRejectsBoundaryViolations() {
        when(harness.supportsPermissionRules()).thenReturn(true);
        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String token = "expanded-rules-token-01234567890123456789";
        var grant = transaction().execute(status -> privateStore.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("ws", "writer", 60_000L)));
        long revision = 0;
        for (int count : List.of(32, 33, 35, 64)) {
            List<String> allow = IntStream.rangeClosed(1, count)
                    .mapToObj(i -> "Bash(example-cli read " + i + ")").toList();
            Map<String, List<String>> rules = Map.of("allow", allow, "ask", List.of(), "deny", List.of());
            long expected = revision;
            var changed = transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor",
                    session, "allow-" + count, "default", expected, null, rules));
            revision = changed.approvalRevision();
            assertThat(changed.permissionRules()).isEqualTo(rules);
            assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).permissionRules()).isEqualTo(rules);
            var selected = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token,
                    new AuthorizeLifecycleRequest("ws", "writer", grant.writerGeneration())));
            assertThat(selected).containsEntry("permissionRules", rules);
            var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "turn-" + count));
            var admission = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN",
                    "expanded-turn-" + count, "digest-" + count, session, input,
                    SubmitHarnessTurn.computePayloadDigest(input)));
            var turn = store.findTurn(tenant, session, admission.turnId()).orElseThrow();
            assertThat(store.findTurnApprovalSelection(tenant, session, turn.promptId()).permissionRules())
                    .isEqualTo(rules);
            jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND session_id=?", tenant, session);
        }
        long current = revision;
        List<String> sixtyFour = IntStream.rangeClosed(1, 64).mapToObj(i -> "Bash(example-cli read " + i + ")").toList();
        List<String> sixtyFive = IntStream.rangeClosed(1, 65).mapToObj(i -> "Bash(example-cli read " + i + ")").toList();
        List<String> thirtyThree = IntStream.rangeClosed(1, 33).mapToObj(i -> "Bash(example-cli read " + i + ")").toList();
        List<String> oversizedBytes = IntStream.rangeClosed(1, 35)
                .mapToObj(i -> "Bash(cmd-" + i + " " + "a".repeat(240) + ")").toList();
        List<Map<String, List<String>>> rejected = List.of(
                Map.of("allow", sixtyFive, "ask", List.of(), "deny", List.of()),
                Map.of("allow", sixtyFour, "ask", List.of("Write"), "deny", List.of()),
                Map.of("allow", List.of(), "ask", thirtyThree, "deny", List.of()),
                Map.of("allow", List.of(), "ask", List.of(), "deny", thirtyThree),
                Map.of("allow", oversizedBytes, "ask", List.of(), "deny", List.of()));
        for (int i = 0; i < rejected.size(); i++) {
            Map<String, List<String>> invalid = rejected.get(i);
            String key = "reject-boundary-" + i;
            assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(tenant, "actor",
                    session, key, "default", current, null, invalid)), "invalid_permission_rules");
        }
    }

    @Test
    void companionCreationModesFollowTheSelectedWorkspace() {
        var mixed = spy(new JdbcManagedWorkspaceRegistry(jdbc));
        org.mockito.Mockito.doReturn(true).when(mixed).externalShellAvailable();
        org.mockito.Mockito.doReturn(true).when(mixed).externalExecutionAllowed(any());
        org.mockito.Mockito.doReturn(true).when(mixed).isExternal(any());
        org.mockito.Mockito.doReturn(true).when(mixed).externalShellAllowed(any());
        var target = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class),
                harness, mixed, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setProvisioner(
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setExternalWorkspaceCompanionEnabled(true);
        org.springframework.test.util.ReflectionTestUtils.invokeMethod(target, "configureExternalFiles", properties);

        assertThat(target.queryWebShellSessionOptions(tenant, "actor", "qwen-code").availableApprovalModes())
                .containsExactly("default", "auto-edit");
        assertThat(transaction().execute(status ->
                target.queryWebShellSessionOptions(tenant, "actor", "qwen-code", "ws")).availableApprovalModes())
                .containsExactly("default", "auto-edit");
        assertThat(registry.externalCreationProfile(tenant, "actor", "ws", true)).isNull();
        assertCode(() -> registry.externalCreationProfile(tenant, "actor", "missing", true), "workspace_not_found");
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(true);
        assertThat(transaction().execute(status ->
                target.queryWebShellSessionOptions(tenant, "actor", "qwen-code", "ws")).availableApprovalModes())
                .containsExactly("default", "auto-edit", "yolo");
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(false);
        org.mockito.Mockito.doReturn(false).when(mixed).externalShellAllowed(any());
        assertThat(transaction().execute(status ->
                target.queryWebShellSessionOptions(tenant, "actor", "qwen-code", "ws")).availableApprovalModes())
                .containsExactly("default", "auto-edit", "yolo");
        org.mockito.Mockito.doReturn(false).when(mixed).isExternal(any());
        assertThat(transaction().execute(status ->
                target.queryWebShellSessionOptions(tenant, "actor", "qwen-code", "ws")).availableApprovalModes())
                .containsExactly("default", "auto-edit", "yolo");
    }

    @Test
    void externalShellReadbackAndMutationMatchLocalShellWhenFeaturePresent() {
        var extRegistry = spy(new JdbcManagedWorkspaceRegistry(jdbc));
        org.mockito.Mockito.doReturn(true).when(extRegistry).isExternal(any());
        org.mockito.Mockito.doReturn(true).when(extRegistry).externalShellAvailable();
        org.mockito.Mockito.doReturn(true).when(extRegistry).externalShellAllowed(any());
        org.mockito.Mockito.doReturn(true).when(extRegistry).externalExecutionAllowed(any());
        when(harness.supportsAutoApproval()).thenReturn(true);
        when(harness.supportsSavedLifecycle("hosted-workspace-external-shell/1")).thenReturn(true);
        when(harness.supportsLifecycle("hosted-workspace-external-shell/1")).thenReturn(true);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        properties.getRuntimeBroker().setProvisioner(
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp")));
        var extStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {}, extRegistry, properties,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), definitions, null);
        var extService = new ManagedAgentService(extStore, new RequestDigests(),
                mock(HarnessCoordinator.class), harness, extRegistry,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        org.springframework.test.util.ReflectionTestUtils.invokeMethod(extService,
                "configureExternalFiles", properties);
        // Without external-shell-approval-selection/1 (older Harness), external-shell stays on asking modes.
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(false);
        assertThat(extService.queryWebShellSessionOptions(tenant, "actor", "qwen-code").availableApprovalModes())
                .containsExactly("default", "auto-edit");
        assertUnsupportedMode(() -> transaction().execute(status -> extService.createWorkspaceSession(
                tenant, "actor", "ext-shell-create-yolo-old", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "yolo", null, null, null, null, null, null, null,
                "hosted-workspace-external-shell/1")), List.of("default", "auto-edit"));
        String extSession = transaction().execute(status -> extService.createWorkspaceSession(
                tenant, "actor", "ext-shell-create-default", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "default", null, null, null, null, null, null, null,
                "hosted-workspace-external-shell/1")).sessionId();
        var readbackOld = extService.queryWebShellSessionApproval(tenant, "actor", extSession);
        assertThat(readbackOld.supported()).isTrue();
        assertThat(readbackOld.approvalMode()).isEqualTo("default");
        assertThat(readbackOld.availableApprovalModes()).containsExactly("default", "auto-edit");
        for (String rejected : List.of("yolo", "auto")) {
            assertUnsupportedMode(() -> transaction().execute(status -> extService.changeWebShellSessionApproval(
                    tenant, "actor", extSession, "ext-shell-old-" + rejected, rejected, 0)),
                    List.of("default", "auto-edit"));
        }

        // With external-shell-approval-selection/1, external-shell matches local hosted-workspace-shell/1.
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(true);
        assertThat(extService.queryWebShellSessionOptions(tenant, "actor", "qwen-code").availableApprovalModes())
                .containsExactly("default", "auto-edit", "yolo");
        String yoloCreated = transaction().execute(status -> extService.createWorkspaceSession(
                tenant, "actor", "ext-shell-create-yolo-new", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "yolo", null, null, null, null, null, null, null,
                "hosted-workspace-external-shell/1")).sessionId();
        assertThat(extService.getWebShellSession(tenant, "actor", yoloCreated).approvalMode()).isEqualTo("yolo");
        var readback = extService.queryWebShellSessionApproval(tenant, "actor", extSession);
        assertThat(readback.supported()).isTrue();
        assertThat(readback.approvalMode()).isEqualTo("default");
        assertThat(readback.availableApprovalModes()).containsExactly("default", "auto", "auto-edit", "yolo");
        assertThat(transaction().execute(status -> extService.changeWebShellSessionApproval(
                tenant, "actor", extSession, "ext-shell-yolo", "yolo", 0)).approvalMode())
                .isEqualTo("yolo");
        assertThat(transaction().execute(status -> extService.changeWebShellSessionApproval(
                tenant, "actor", extSession, "ext-shell-auto", "auto", 1)).approvalMode())
                .isEqualTo("auto");
        assertThat(extService.getWebShellSession(tenant, "actor", extSession).approvalMode()).isEqualTo("auto");
        // Withdrawn capability preserves the stored mode in readback while refusing changes back to it.
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(false);
        assertThat(extService.queryWebShellSessionApproval(tenant, "actor", extSession).availableApprovalModes())
                .containsExactly("default", "auto", "auto-edit");
        assertUnsupportedMode(() -> transaction().execute(status -> extService.changeWebShellSessionApproval(
                tenant, "actor", extSession, "ext-shell-withdrawn-yolo", "yolo", 2)),
                List.of("default", "auto-edit"));
        when(harness.isAvailable()).thenReturn(true);
        assertThat(extService.getPublicSession(tenant, "actor", extSession).capabilities().foregroundShell()).isFalse();
        transaction().execute(status -> extService.changeWebShellSessionApproval(
                tenant, "actor", yoloCreated, "back-to-asking", "default", 0));
        var backToAsking = extService.getWebShellSession(tenant, "actor", yoloCreated);
        assertThat(backToAsking.approvalMode()).isEqualTo("default");
        assertThat(backToAsking.capabilities().foregroundShell()).isFalse();
        assertThat(backToAsking.capabilities().workspaceTurns()).isFalse();
        var blocks = List.of(new ApiModels.InputBlock("input_text", "hello"));
        assertCode(() -> extService.submitTurn(tenant, "actor", "blocked", yoloCreated, blocks), "workspace_unavailable");
        assertThat(extStore.findCommand(tenant, "SUBMIT_TURN", "blocked")).isEmpty();
        // Switching to default cannot remove the initial yolo mode's capability requirement.
        assertCode(() -> extService.admitTerminalSession(tenant, "actor", yoloCreated), "workspace_unavailable");
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(true);
        assertThat(extService.getWebShellSession(tenant, "actor", yoloCreated).capabilities().foregroundShell()).isTrue();
        assertThat(extService.admitTerminalSession(tenant, "actor", yoloCreated).sessionId()).isEqualTo(yoloCreated);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var turn = transaction().execute(status -> extStore.insertTurnCommand(tenant, "SUBMIT_TURN", "ext-shell-turn",
                "ext-shell-digest", extSession, input, SubmitHarnessTurn.computePayloadDigest(input), "actor"));
        String prompt = extStore.findTurn(tenant, extSession, turn.turnId()).orElseThrow().promptId();
        assertThat(extStore.findTurnApprovalSelection(tenant, extSession, prompt))
                .isEqualTo(new WebShellApprovalSelection("auto", 2));

        jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND session_id=?", tenant, extSession);
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(false);
        transaction().execute(status -> extService.changeWebShellSessionApproval(
                tenant, "actor", extSession, "recover-asking", "default", 2));
        var recovered = extService.getWebShellSession(tenant, "actor", extSession).capabilities();
        assertThat(recovered.foregroundShell()).isTrue();
        assertThat(recovered.workspaceTurns()).isTrue();
        assertThat(transaction().execute(status -> extService.submitTurn(tenant, "actor", "recovered", extSession, blocks))
                .turnId()).isNotNull();

        // Initial asking mode, then an explicit yolo selection, then the capability is withdrawn:
        // the submit gate must refuse before recording the turn.
        String gateSession = transaction().execute(status -> extService.createWorkspaceSession(
                tenant, "actor", "gate-default", "qwen-code", null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "default", null, null, null, null, null, null, null,
                "hosted-workspace-external-shell/1")).sessionId();
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(true);
        assertThat(transaction().execute(status -> extService.changeWebShellSessionApproval(
                tenant, "actor", gateSession, "gate-yolo", "yolo", 0)).approvalMode()).isEqualTo("yolo");
        when(harness.supportsExternalShellApprovalSelection()).thenReturn(false);
        assertThat(extService.getWebShellSession(tenant, "actor", gateSession).capabilities().foregroundShell())
                .isFalse();
        assertCode(() -> extService.submitTurn(tenant, "actor", "gate-blocked", gateSession, blocks),
                "workspace_unavailable");
        assertThat(extStore.findCommand(tenant, "SUBMIT_TURN", "gate-blocked")).isEmpty();
        // The initial default mode still passes server-side terminal admission despite the live yolo selection.
        assertThat(extService.admitTerminalSession(tenant, "actor", gateSession).sessionId()).isEqualTo(gateSession);
    }

    @Test
    void extensionEnabledPinnedDefinitionsKeepConsistentReadbackRejectionAndTurnSelection() throws Exception {
        var shellDef = defineWithExtensions("hosted-workspace-shell/1", "auto-edit");
        var shellOptions = service.queryWebShellSessionOptions(tenant, "actor", shellDef.agentId());
        assertThat(shellOptions.approvalMode()).isEqualTo("auto-edit");
        assertThat(shellOptions.availableApprovalModes()).containsExactly("auto-edit");
        assertUnsupportedMode(() -> transaction().execute(status -> service.createWorkspaceSession(tenant, "actor",
                "ext-pin-bad-yolo", shellDef.agentId(), null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "yolo")), List.of("auto-edit"));
        String extSession = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor",
                "ext-pin-ok", shellDef.agentId(), null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "auto-edit")).sessionId();
        assertThat(service.getWebShellSession(tenant, "actor", extSession).approvalMode()).isEqualTo("auto-edit");
        assertThat(service.getWebShellSession(tenant, "actor", extSession).initialApprovalMode()).isEqualTo("auto-edit");
        var approval = service.queryWebShellSessionApproval(tenant, "actor", extSession);
        assertThat(approval.supported()).isTrue();
        assertThat(approval.approvalMode()).isEqualTo("auto-edit");
        assertThat(approval.availableApprovalModes()).containsExactly("default", "auto-edit", "yolo");
        var changed = transaction().execute(status -> service.changeWebShellSessionApproval(
                tenant, "actor", extSession, "ext-pin-yolo", "yolo", 0));
        assertThat(changed.approvalMode()).isEqualTo("yolo");
        assertThat(changed.approvalRevision()).isEqualTo(1L);
        var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "hello"));
        var turn = transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "ext-pin-turn",
                "ext-pin-turn-digest", extSession, input, SubmitHarnessTurn.computePayloadDigest(input)));
        String prompt = store.findTurn(tenant, extSession, turn.turnId()).orElseThrow().promptId();
        assertThat(store.findTurnApprovalSelection(tenant, extSession, prompt))
                .isEqualTo(new WebShellApprovalSelection("yolo", 1));
        assertThat(service.getWebShellSession(tenant, "actor", extSession).approvalMode()).isEqualTo("yolo");
        assertThat(service.getWebShellSession(tenant, "actor", extSession).initialApprovalMode()).isEqualTo("auto-edit");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", extSession).approvalMode()).isEqualTo("yolo");

        var mcpDef = defineWithExtensions("hosted-workspace-mcp/1", "auto-edit");
        assertUnsupportedMode(() -> transaction().execute(status -> service.createWorkspaceSession(tenant, "actor",
                "mcp-pin-bad-yolo", mcpDef.agentId(), null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "yolo")), List.of("auto-edit"));
        String mcpSession = transaction().execute(status -> service.createWorkspaceSession(tenant, "actor",
                "mcp-pin-ok", mcpDef.agentId(), null, null, null, List.of(),
                new WorkspaceSelection("ws", "."), "auto-edit")).sessionId();
        var mcpApproval = service.queryWebShellSessionApproval(tenant, "actor", mcpSession);
        assertThat(mcpApproval.supported()).isFalse();
        assertThat(mcpApproval.approvalMode()).isEqualTo("auto-edit");
        assertThat(mcpApproval.availableApprovalModes()).containsExactly("auto-edit");
        assertCode(() -> transaction().execute(status -> service.changeWebShellSessionApproval(
                tenant, "actor", mcpSession, "mcp-pin-change", "yolo", 0)), "unsupported_feature");
    }

    private JdbcManagedAgentDefinitionStore.DefinitionRevision defineWithExtensions(
            String profile, String mode) throws Exception {
        String agent = "agent_" + UUID.randomUUID().toString().replace("-", "");
        var content = Map.of(
                "model", Map.of(),
                "instructions", "Review the project",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", profile)),
                "permission_policy", Map.of("approval_mode", mode),
                "skills", List.of(Map.of("name", "review", "description", "Review skill", "body", "Inspect changes.")),
                "mcp_servers", List.of(Map.of("server_id", "mcp-ro", "server_revision", 1,
                        "definition_digest", "a".repeat(64))));
        String body = json.writeValueAsString(content);
        String digest = new RequestDigests().digest(content);
        return definitions.create(tenant, "definition-" + agent, digest, agent, digest.substring(7), body, 1).revision();
    }

    @ParameterizedTest
    @CsvSource({"true,true,false", "false,true,false", "true,false,false", "false,false,false",
            "true,true,true", "false,true,true"})
    void admitsApprovalTighteningOnCleanlyIdleSuspendedSessionAndPersistsAcrossResumption(
            boolean live, boolean wakeStamped, boolean wakePending) {
        when(harness.supportsLiveApprovalSelection()).thenReturn(live);
        assertThat(change("actor", "initial-yolo", "yolo", 0).approvalRevision()).isEqualTo(1);
        jdbc.update("UPDATE ma_session SET model_id='qwen-max', model_revision=3"
                + " WHERE tenant_id=? AND session_id=?", tenant, session);
        ManagedAgentStore modelStore = storeWithModel("qwen-max");
        for (int i = 1; i <= 2; i++) {
            int turnNumber = i;
            var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "turn-" + turnNumber));
            var admitted = transaction().execute(status -> modelStore.insertTurnCommand(tenant, "SUBMIT_TURN",
                    "settled-" + turnNumber, "digest-" + turnNumber, session, input,
                    SubmitHarnessTurn.computePayloadDigest(input)));
            jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE tenant_id=? AND session_id=? AND turn_id=?",
                    tenant, session, admitted.turnId());
        }
        String token = "idle-suspend-writer-token-0123456789012";
        sealCleanIdleSuspension(token, wakeStamped, wakePending);
        jdbc.update("INSERT INTO ma_session_record (tenant_id,workspace_id,session_id,domain,record_id,revision,"
                + "record_resource_id,gmt_create,record_kind,state,runtime_state)"
                + " VALUES (?,'ws',?,'shell','settled-run',1,'res-settled',1,'DOMAIN','settled',NULL)",
                tenant, session);
        jdbc.update("INSERT INTO ma_user_message (tenant_id,session_id,message_id,sequence_number,revision,"
                + "actor_id,input_json,state) VALUES (?,?,'consumed-1',1,1,'actor','[]','consumed')",
                tenant, session);

        var sealedHead = jdbc.queryForMap("SELECT * FROM ma_session_head WHERE tenant_id=? AND session_id=?",
                tenant, session);
        assertThat(sealedHead.get("state")).isEqualTo("SEALED");
        assertThat(sealedHead.get("activation_phase")).isEqualTo("released");
        assertThat(sealedHead.get("wake_seal_revision")).isEqualTo(wakeStamped ? 1L : null);
        assertThat(jdbc.queryForObject("SELECT is_wake_pending FROM ma_session_head WHERE tenant_id=? AND session_id=?",
                Integer.class, tenant, session)).isEqualTo(wakePending ? 1 : 0);
        assertCode(() -> transaction().execute(status -> modelStore.changeSessionModel(tenant, "actor", session,
                "model-while-suspended", "digest-model", "qwen-max", 3, true)), "session_context_busy");

        grant("reader", "READER");
        assertCode(() -> change("reader", "reader-suspended", "default", 1), "session_operation_forbidden");
        assertCode(() -> change("stranger", "stranger-suspended", "default", 1), "session_not_found");
        assertCode(() -> change("actor", "stale-suspended", "default", 0), "approval_selection_conflict");

        var tightened = change("actor", "require-approval", "default", 1);
        assertThat(tightened.approvalMode()).isEqualTo("default");
        assertThat(tightened.approvalRevision()).isEqualTo(2);
        assertThat(tightened.replayed()).isFalse();

        var replayed = change("actor", "require-approval", "default", 1);
        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.approvalMode()).isEqualTo("default");
        assertThat(replayed.approvalRevision()).isEqualTo(2);

        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).approvalMode()).isEqualTo("default");
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).approvalRevision()).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id=? AND session_id=?",
                Integer.class, tenant, session)).isEqualTo(2);
        assertThat(jdbc.queryForMap("SELECT model_id, model_revision FROM ma_session WHERE tenant_id=? AND session_id=?",
                tenant, session)).containsEntry("model_id", "qwen-max").containsEntry("model_revision", 3L);
        // Asserted before acquireWriter, which flips the head back to ACTIVE and clears wake_seal_*.
        assertThat(jdbc.queryForMap("SELECT * FROM ma_session_head WHERE tenant_id=? AND session_id=?",
                tenant, session)).isEqualTo(sealedHead);

        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var resumed = transaction().execute(status -> privateStore.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("ws", "writer-2", 60_000L)));
        assertThat(resumed.writerGeneration()).isEqualTo(2L);
        var selection = transaction().execute(status -> privateStore.approvalSelection(tenant, session, token,
                new AuthorizeLifecycleRequest("ws", "writer-2", resumed.writerGeneration())));
        assertThat(selection).containsEntry("mode", "default").containsEntry("revision", 2L);
        assertThat(service.queryWebShellSessionApproval(tenant, "actor", session).approvalMode()).isEqualTo("default");
        assertThat(service.getWebShellSession(tenant, "actor", session).approvalMode()).isEqualTo("default");

        var nextInput = List.<Map<String, Object>>of(Map.of("type", "text", "text", "after-resume"));
        var nextTurn = transaction().execute(status -> modelStore.insertTurnCommand(tenant, "SUBMIT_TURN",
                "after-resume", "digest-3", session, nextInput, SubmitHarnessTurn.computePayloadDigest(nextInput)));
        var turnRecord = store.findTurn(tenant, session, nextTurn.turnId()).orElseThrow();
        assertThat(store.findTurnApprovalSelection(tenant, session, turnRecord.promptId()))
                .isEqualTo(new WebShellApprovalSelection("default", 2));
    }

    @ParameterizedTest
    @CsvSource({"unreleased-activation,true", "unreleased-activation,false",
            "lagging-activation,true", "lagging-activation,false",
            "recovery-blocked-head,true", "recovery-blocked-head,false",
            "background-hold,true", "background-hold,false",
            "unproven-wake,true", "unproven-wake,false",
            "stale-wake-stamp,true", "stale-wake-stamp,false",
            "parked-metadata,true", "parked-metadata,false",
            "parked-approval-revision,true", "parked-approval-revision,false",
            "parked-owner,true", "parked-owner,false",
            "open-operation,true", "open-operation,false",
            "pending-session-command,true", "pending-session-command,false",
            "active-turn,true", "active-turn,false",
            "decidable-action,true", "decidable-action,false",
            "retained-runtime,true", "retained-runtime,false",
            "user-shell-hold,true", "user-shell-hold,false",
            "live-domain-run,true", "live-domain-run,false",
            "owed-cleanup,true", "owed-cleanup,false",
            "staged-wake,true", "staged-wake,false",
            "queued-user-message,true", "queued-user-message,false",
            "recovery-blocked-turn,true", "recovery-blocked-turn,false",
            "closed,true", "closed,false"})
    void refusesApprovalChangeOnUncleanOrUnsettledSealedSession(String shape, boolean live) {
        when(harness.supportsLiveApprovalSelection()).thenReturn(live);
        assertThat(change("actor", "initial-yolo", "yolo", 0).approvalRevision()).isEqualTo(1);
        sealCleanIdleSuspension("unclean-seal-writer-token-0123456789012", true);
        switch (shape) {
            case "unreleased-activation" -> jdbc.update(
                    "UPDATE ma_session_head SET activation_phase='active' WHERE tenant_id=? AND session_id=?",
                    tenant, session);
            case "lagging-activation" -> jdbc.update(
                    "UPDATE ma_session_head SET activation_head_revision=0 WHERE tenant_id=? AND session_id=?",
                    tenant, session);
            case "recovery-blocked-head" -> jdbc.update(
                    "UPDATE ma_session_head SET recovery_status='BLOCKED' WHERE tenant_id=? AND session_id=?",
                    tenant, session);
            case "background-hold" -> jdbc.update(
                    "UPDATE ma_session_head SET wake_seal_background=1 WHERE tenant_id=? AND session_id=?",
                    tenant, session);
            case "unproven-wake" -> jdbc.update(
                    "UPDATE ma_session_head SET is_wake_pending=1, wake_seal_revision=NULL"
                            + " WHERE tenant_id=? AND session_id=?", tenant, session);
            case "stale-wake-stamp" -> jdbc.update(
                    "UPDATE ma_session_head SET is_wake_pending=1, wake_seal_revision=0"
                            + " WHERE tenant_id=? AND session_id=?", tenant, session);
            case "parked-metadata" -> jdbc.update(
                    "UPDATE ma_session_head SET wake_seal_parked_prompt_id='other-prompt',"
                            + " wake_seal_parked_until=9999999999999 WHERE tenant_id=? AND session_id=?",
                    tenant, session);
            case "parked-approval-revision" -> jdbc.update(
                    "UPDATE ma_session_head SET wake_seal_parked_approval_revision=0"
                            + " WHERE tenant_id=? AND session_id=?", tenant, session);
            case "parked-owner" -> jdbc.update(
                    "UPDATE ma_session_head SET wake_seal_parked_owner='wake'"
                            + " WHERE tenant_id=? AND session_id=?", tenant, session);
            case "open-operation" -> transaction().execute(status -> LegacyCwdOperations.seed(
                    jdbc, store, tenant, session, "actor", "actor-digest", "cwd", "digest-cwd", "sub", 1));
            case "pending-session-command" -> jdbc.update(
                    "INSERT INTO ma_request_receipt (receipt_key,namespace,tenant_id,scope_kind,scope_ref,scope_id,"
                            + "idempotency_key,idempotency_digest,request_digest,operation,state,session_id,"
                            + "gmt_create,gmt_modified) VALUES (?,?,?,'SESSION',?,?,'pending-cmd',?,?,'RENAME',"
                            + "'PENDING',?,1,1)",
                    org.apache.commons.codec.digest.DigestUtils.sha256Hex("receipt-" + tenant),
                    "SESSION_COMMAND", tenant,
                    ("scope-" + tenant).getBytes(java.nio.charset.StandardCharsets.UTF_8),
                    session.getBytes(java.nio.charset.StandardCharsets.UTF_8),
                    org.apache.commons.codec.digest.DigestUtils.sha256Hex("key-" + tenant),
                    "sha256:" + "0".repeat(64), session);
            case "active-turn" -> {
                var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "running"));
                transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "running-turn",
                        "digest-running", session, input, SubmitHarnessTurn.computePayloadDigest(input)));
            }
            case "decidable-action" -> jdbc.update(
                    "INSERT INTO ma_session_record (tenant_id,session_id,domain,record_id,revision,gmt_create,"
                            + "record_kind,state,action_id,action_version,options_json)"
                            + " VALUES (?,?,'action','action-sealed',1,1,'ACTION','requested','action-sealed',1,?)",
                    tenant, session, "{\"expiresAt\":" + (System.currentTimeMillis() + 100_000) + "}");
            case "retained-runtime" -> jdbc.update(
                    "INSERT INTO ma_runtime_session (scope_id,runtime_session_id,tenant_id,workspace_id,"
                            + "workspace_generation,canonical_cwd,capability_digest,isolation_class,"
                            + "harness_session_id,turn_kind,binding_id,runtime_generation,session_state,"
                            + "record_version,last_active_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    ("scope-" + tenant).getBytes(java.nio.charset.StandardCharsets.UTF_8), "rt-" + tenant, tenant, "ws",
                    "1".getBytes(java.nio.charset.StandardCharsets.UTF_8), ".",
                    "cap".getBytes(java.nio.charset.StandardCharsets.UTF_8), "standard",
                    session, "shell", "binding-1", 1L, "ACTIVE", 1L, 0L);
            // The runtime session stays RELEASED so hasRetainedRuntimeSession
            // does not fire first: this shape decides on the shell hold alone.
            case "user-shell-hold" -> {
                jdbc.update(
                        "INSERT INTO ma_runtime_session (scope_id,runtime_session_id,tenant_id,workspace_id,"
                            + "workspace_generation,canonical_cwd,capability_digest,isolation_class,"
                            + "harness_session_id,turn_kind,binding_id,runtime_generation,session_state,"
                            + "record_version,last_active_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        ("scope-" + tenant).getBytes(java.nio.charset.StandardCharsets.UTF_8), "rt-" + tenant, tenant, "ws",
                        "1".getBytes(java.nio.charset.StandardCharsets.UTF_8), ".",
                        "cap".getBytes(java.nio.charset.StandardCharsets.UTF_8), "standard",
                        session, "terminal", "binding-1", 1L, "RELEASED", 1L, 0L);
                jdbc.update(
                        "INSERT INTO ma_tool_execution (execution_call_id,idempotency_key,binding_id,"
                            + "runtime_generation,harness_session_id,runtime_session_id,turn_id,tool_call_id,"
                            + "request_digest,reference_json,execution_state,last_sequence,is_cancel_requested,"
                            + "dispatch_generation,record_version) VALUES (?,?, 'binding-1',1,?,?,'turn-1',"
                            + "'cmd-1','sha256:digest','{}','PREPARED',0,0,0,0)",
                        "call-shell-" + tenant, "idem-shell-" + tenant, session, "rt-" + tenant);
            }
            case "live-domain-run" -> jdbc.update(
                    "INSERT INTO ma_session_record (tenant_id,workspace_id,session_id,domain,record_id,revision,"
                            + "record_resource_id,gmt_create,record_kind,state,runtime_state)"
                            + " VALUES (?,'ws',?,'shell','run-1',1,'res-run',1,'DOMAIN','running','ready')",
                    tenant, session);
            case "owed-cleanup" -> {
                jdbc.update("INSERT INTO ma_resource (tenant_id,workspace_id,session_id,resource_id,kind,"
                        + "schema_version,byte_length,sha256,storage_kind,state,gmt_create)"
                        + " VALUES (?,'ws',?,'res-1',?,1,2,?,'INLINE','REFERENCED',1)",
                        tenant, session, "cleanup".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                        "0".repeat(64));
                jdbc.update("INSERT INTO ma_resource_ref (owner_kind,owner_ref,owner_revision,tenant_id,"
                        + "workspace_id,session_id,resource_id,gmt_create,runtime_binding_id)"
                        + " VALUES ('HOSTED_CLEANUP',?,1,?,'ws',?,'res-1',1,'binding-1')",
                        "cleanup-1".getBytes(java.nio.charset.StandardCharsets.UTF_8), tenant, session);
            }
            case "staged-wake" -> jdbc.update(
                    "INSERT INTO ma_runtime_stage (execution_call_id_hash,execution_call_id,delivery_seq,"
                            + "runtime_session_key,binding_id,runtime_generation,entry_kind,entry_json,"
                            + "is_wake_worthy,staged_bytes,gmt_create)"
                            + " VALUES (?,?,1,?,?,1,'terminal','{}',1,0,1)",
                    org.apache.commons.codec.digest.DigestUtils.sha256Hex("call-" + tenant),
                    ("call-" + tenant).getBytes(java.nio.charset.StandardCharsets.UTF_8),
                    ManagedSessionStore.sessionScopeKey(tenant, session),
                    "binding-1".getBytes(java.nio.charset.StandardCharsets.UTF_8));
            case "queued-user-message" -> jdbc.update(
                    "INSERT INTO ma_user_message (tenant_id,session_id,message_id,sequence_number,revision,"
                            + "actor_id,input_json,state) VALUES (?,?,'msg-1',1,1,'actor','[]','queued')",
                    tenant, session);
            case "recovery-blocked-turn" -> {
                var input = List.<Map<String, Object>>of(Map.of("type", "text", "text", "blocked"));
                transaction().execute(status -> store.insertTurnCommand(tenant, "SUBMIT_TURN", "blocked-turn",
                        "digest-blocked", session, input, SubmitHarnessTurn.computePayloadDigest(input)));
                jdbc.update("UPDATE ma_turn SET status='RECOVERY_BLOCKED' WHERE tenant_id=? AND session_id=?",
                        tenant, session);
            }
            case "closed" -> jdbc.update(
                    "UPDATE ma_session SET status='CLOSED' WHERE tenant_id=? AND session_id=?", tenant, session);
            default -> throw new IllegalArgumentException(shape);
        }

        // A CLOSED Session is refused by the unconditional status guard in
        // requirePolicyChange, which runs before the relaxed sealed-head check.
        String expected = shape.equals("closed") ? "session_state_conflict"
                : !live && (shape.equals("active-turn") || shape.equals("decidable-action"))
                        ? "turn_active" : "session_context_busy";
        assertCode(() -> change("actor", "refused-" + shape, "default", 1), expected);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id=?"
                + " AND operation='SET_APPROVAL'", Integer.class, tenant)).isEqualTo(1);
        assertThat(store.findApprovalSelections(tenant, List.of(session)).get(session))
                .isEqualTo(new WebShellApprovalSelection("yolo", 1));
    }

    private ManagedAgentStore storeWithModel(String modelId) {
        var properties = new ManagedAgentProperties();
        properties.setDefinitionToolProfiles(List.of("hosted-workspace-files/1", "hosted-workspace-shell/1",
                "hosted-workspace-shell/3", "hosted-workspace-shell/4", "hosted-workspace-files/2",
                "hosted-workspace-files/3", "hosted-workspace-files/4", "hosted-workspace-read/1"));
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        var model = new ManagedAgentProperties.ModelOption();
        model.setModelId(modelId);
        model.setLabel("Test model");
        properties.setModelCatalog(List.of(model));
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp")));
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(),
                ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(),
                definitions, null);
    }

    private void sealCleanIdleSuspension(String token, boolean wakeStamped) {
        sealCleanIdleSuspension(token, wakeStamped, false);
    }

    private void sealCleanIdleSuspension(String token, boolean wakeStamped, boolean wakePending) {
        var privateStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var grant = transaction().execute(status -> privateStore.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("ws", "writer-1", 60_000L)));
        jdbc.update("UPDATE ma_session_head SET journal_revision=1, wake_head_revision=1,"
                + " activation_phase='released', activation_head_revision=1, is_wake_pending=0"
                + " WHERE tenant_id=? AND session_id=?", tenant, session);
        WakeStamp wake = wakeStamped ? new WakeStamp(1, wakePending, 0, false, null) : null;
        transaction().execute(status -> privateStore.sealWriter(tenant, session, token,
                new SealWriterRequest("ws", "writer-1", grant.writerGeneration(), wake)));
    }

    private JdbcManagedAgentDefinitionStore.DefinitionRevision define(String profile, String mode) throws Exception {
        String agent = "agent_" + UUID.randomUUID().toString().replace("-", "");
        var content = Map.of("model", Map.of(), "instructions", "Review the project",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", profile)),
                "permission_policy", Map.of("approval_mode", mode));
        String body = json.writeValueAsString(content);
        String digest = new RequestDigests().digest(content);
        return definitions.create(tenant, "definition-" + agent, digest, agent, digest.substring(7), body, 1).revision();
    }

    private String customSession(String profile, String mode) throws Exception {
        var definition = define(profile, mode);
        return transaction().execute(status -> service.createWorkspaceSession(tenant, "actor", "create-" + definition.agentId(),
                definition.agentId(), null, null, null, List.of(), new WorkspaceSelection("ws", "."))).sessionId();
    }

    private ManagedAgentService service(ManagedAgentStore source) {
        return new ManagedAgentService(source, new RequestDigests(), mock(HarnessCoordinator.class), harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    private WebShellApprovalChangeResult change(String actor, String key, String mode, long revision) {
        return transaction().execute(status -> service.changeWebShellSessionApproval(tenant, actor, session, key, mode, revision));
    }

    private void grant(String actor, String role) {
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id=? AND workspace_id=? AND actor_id=?", tenant, "ws", actor);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,?,?,?)",
                tenant, "ws", actor.getBytes(java.nio.charset.StandardCharsets.UTF_8), role);
    }

    private TransactionTemplate transaction() { return new TransactionTemplate(manager); }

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
