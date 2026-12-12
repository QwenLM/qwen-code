package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class AgentActionParkingMetricsTest {
    private static final String TENANT = "park-metrics-tenant";
    private static final String OWNER = "dispatcher";
    private static final String ACTION_ID = "tool_approval_" + "a".repeat(32);
    private static final ObjectMapper JSON = new ObjectMapper();

    private final AtomicLong now = new AtomicLong(1_000_000L);
    private final List<String> events = new ArrayList<>();
    private final ActionParkingMetrics recorder = new ActionParkingMetrics() {
        @Override
        public void recordParkSucceeded(String tenantId, String sessionId, String turnId,
                long parkedAtMs, long parkedUntilMs) {
            events.add("park:" + turnId + ":" + parkedAtMs + ":" + parkedUntilMs);
        }

        @Override
        public void recordParkCasRefused(String reason) {
            events.add("refused:" + reason);
        }

        @Override
        public void recordUnparked(String tenantId, String sessionId, String turnId,
                String reason, long parkedDurationMs, long unparkedAtMs) {
            events.add("unpark:" + turnId + ":" + reason + ":" + parkedDurationMs);
        }

        @Override
        public void recordTurnClaimed(String tenantId, String sessionId, String turnId,
                long claimedAtMs, Long retryAfterMs) {
            events.add("claimed:" + turnId + ":" + retryAfterMs);
        }
    };

    private JdbcTemplate jdbc;
    private TransactionTemplate transaction;
    private Clock clock;
    private ManagedAgentStore store;
    private JdbcManagedActionStore actionStore;
    private String sessionId;

    @BeforeEach
    void setUp() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:park-metrics-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
        clock = new Clock() {
            @Override
            public ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return Instant.ofEpochMilli(now.get());
            }
        };
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, 'workspace', 1, 'storage', 'Workspace', ?, ?, 'ACTIVE')",
                TENANT, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, 'workspace', ?, 'OWNER')",
                TENANT, "actor".getBytes(StandardCharsets.UTF_8));
        store = storeWithMetrics(recorder);
        actionStore = new JdbcManagedActionStore(jdbc, store);
        sessionId = transaction.execute(ignored -> store.insertWorkspaceSessionCommand(
                SessionCreationCommand.builder()
                        .tenantId(TENANT)
                        .actorId("actor")
                        .idempotencyKey("create")
                        .requestDigest("digest-create")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build()).sessionId());
        events.clear();
    }

    @Test
    void recordsParkSuccessCasRefusalsAndRollbackSilence() {
        Admission turn = parkableTurn("t1");
        long until = jdbc.queryForObject("SELECT wake_seal_parked_until FROM ma_session_head WHERE session_id = ?",
                Long.class, sessionId);

        // Rolled-back park transaction must emit no metric.
        transaction.executeWithoutResult(status -> {
            assertThat(store.parkTurnForAction(TENANT, sessionId, turn.turnId(), OWNER)).isTrue();
            status.setRollbackOnly();
        });
        assertThat(events).isEmpty();

        // Missing certificate does not count as a park CAS refusal.
        jdbc.update("UPDATE ma_session_head SET wake_seal_revision = NULL WHERE session_id = ?", sessionId);
        assertThat(store.parkTurnForAction(TENANT, sessionId, turn.turnId(), OWNER)).isFalse();
        assertThat(events).isEmpty();
        jdbc.update("UPDATE ma_session_head SET wake_seal_revision = 1 WHERE session_id = ?", sessionId);

        // Unfinished ACTION_RESPONSE counts as delayed_delivery churn.
        jdbc.update("INSERT INTO ma_operation (operation_ref,scope_kind,scope_id,target_kind,target_id,tenant_id,"
                        + "session_id,operation_id,operation_kind,request_digest,request_json,phase,state,"
                        + "gmt_create,gmt_modified) VALUES (?,'SESSION',?,'SESSION',?,?,?,?,'ACTION_RESPONSE',"
                        + "'digest','{}','PENDING','PENDING',0,0)",
                ManagedIdentityRefs.operationRef("ACTION_RESPONSE", TENANT, "SESSION", sessionId, sessionId, "op-1"),
                sessionId, sessionId, TENANT, sessionId, "op-1");
        assertThat(store.parkTurnForAction(TENANT, sessionId, turn.turnId(), OWNER)).isFalse();
        assertThat(events).containsExactly("refused:delayed_delivery");
        events.clear();
        jdbc.update("DELETE FROM ma_operation WHERE operation_id = 'op-1'");

        // Approval revision mismatch counts as race.
        jdbc.update("UPDATE ma_session_head SET wake_seal_parked_approval_revision = 9 WHERE session_id = ?",
                sessionId);
        assertThat(store.parkTurnForAction(TENANT, sessionId, turn.turnId(), OWNER)).isFalse();
        assertThat(events).containsExactly("refused:race");
        events.clear();
        jdbc.update("UPDATE ma_session_head SET wake_seal_parked_approval_revision = 0 WHERE session_id = ?",
                sessionId);

        // Committed park records exact timestamps.
        Boolean committed = transaction.execute(status -> store.parkTurnForAction(TENANT, sessionId, turn.turnId(), OWNER));
        assertThat(committed).isTrue();
        assertThat(events).containsExactly("park:" + turn.turnId() + ":" + now.get() + ":" + until);
    }

    @Test
    void recordsUnparkDurationForDecisionApprovalChangeAndCancel() {
        // 1. Decision unpark
        Admission t1 = parkableTurn("decision");
        assertThat(store.parkTurnForAction(TENANT, sessionId, t1.turnId(), OWNER)).isTrue();
        events.clear();
        now.addAndGet(4_200L);
        transaction.execute(ignored -> actionStore.admit(TENANT, sessionId, null, "actor", DigestUtils.sha256Hex("actor"),
                "k-decision", "d-decision", ACTION_ID,
                JSON.createObjectNode().put("optionId", "allow").put("inputRevision", 1)
                        .put("policyRevision", "p1"),
                now.get()));
        assertThat(events).containsExactly("unpark:" + t1.turnId() + ":decision:4200");

        // 2. Approval-mode change unpark
        jdbc.update("UPDATE ma_turn SET error_code = ?, gmt_modified = ? WHERE turn_id = ?",
                TurnExecutionStore.HARNESS_ACTION_PARKED, now.get(), t1.turnId());
        jdbc.update("DELETE FROM ma_operation WHERE operation_kind = 'ACTION_RESPONSE'");
        events.clear();
        now.addAndGet(3_100L);
        transaction.execute(ignored -> store.changeSessionApproval(TENANT, "actor", sessionId,
                "k-approval", "d-approval", "yolo", 0L, true, true, null, false, true));
        assertThat(events).containsExactly("unpark:" + t1.turnId() + ":approval_change:3100");

        // 3. Cancel unpark
        jdbc.update("UPDATE ma_turn SET error_code = ?, gmt_modified = ? WHERE turn_id = ?",
                TurnExecutionStore.HARNESS_ACTION_PARKED, now.get(), t1.turnId());
        events.clear();
        now.addAndGet(2_500L);
        transaction.execute(ignored -> store.insertCancelCommand(TENANT, "CANCEL_TURN",
                "k-cancel", "d-cancel", sessionId, t1.turnId(), "actor"));
        assertThat(events).containsExactly("unpark:" + t1.turnId() + ":cancel:2500");
    }

    @Test
    void coordinatorClaimOfExpiredParkedTurnForwardsDeadlineAndIsolatesSinkFailure() throws Exception {
        Admission turn = parkableTurn("expired-coord");
        long expiredUntil = store.databaseNow() - 500L;
        jdbc.update("UPDATE ma_session_head SET wake_seal_parked_until = ? WHERE session_id = ?",
                expiredUntil, sessionId);
        Boolean parked = transaction.execute(
                status -> store.parkTurnForAction(TENANT, sessionId, turn.turnId(), OWNER));
        assertThat(parked).isTrue();
        events.clear();

        var executor = Executors.newSingleThreadExecutor();
        var coordinator = new HarnessCoordinator(store, mock(HarnessConnector.class), new HarnessEventProjector(),
                mock(RuntimeWarmer.class), executor, Clock.systemUTC(), new ManagedAgentProperties());
        var tracer = mock(ManagedTracer.class);
        when(tracer.spanBuilder(anyString()))
                .thenAnswer(inv -> ManagedTracer.NOOP.spanBuilder(inv.getArgument(0)));
        coordinator.configureTracer(tracer);
        coordinator.configureActionParkingMetrics(new ActionParkingMetrics() {
            @Override
            public void recordTurnClaimed(String tenantId, String sessionId, String turnId,
                    long claimedAtMs, Long retryAfterMs) {
                recorder.recordTurnClaimed(tenantId, sessionId, turnId, claimedAtMs, retryAfterMs);
                throw new IllegalStateException("coordinator metrics failure");
            }
        });
        try {
            coordinator.dispatch(TENANT, sessionId, turn.turnId());
            executor.shutdown();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            coordinator.close();
        }
        // Pins both the claimTurn retry_after forwarding and coordinator isolation of a throwing sink.
        assertThat(events).containsExactly("claimed:" + turn.turnId() + ":" + expiredUntil);
        verify(tracer).spanBuilder("managed_agent.turn.dispatch");
    }

    @Test
    void throwingMetricsSinkDoesNotAbortCommittedPark() {
        Admission turn = parkableTurn("throwing-sink");
        ManagedAgentStore throwingStore = storeWithMetrics(new ActionParkingMetrics() {
            @Override
            public void recordParkSucceeded(String tenantId, String sessionId, String turnId,
                    long parkedAtMs, long parkedUntilMs) {
                throw new IllegalStateException("metrics failure");
            }
        });
        Boolean parked = transaction.execute(
                status -> throwingStore.parkTurnForAction(TENANT, sessionId, turn.turnId(), OWNER));
        assertThat(parked).isTrue();
    }

    private ManagedAgentStore storeWithMetrics(ActionParkingMetrics metrics) {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        return new ManagedAgentStore(jdbc, JSON, clock, ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new SdkHarnessRules(),
                new LocalWorktreeFiles(), new JdbcManagedSessionSkills(jdbc, JSON, new RequestDigests(), null),
                null, null, null, null, null, null, null, null, metrics);
    }

    private Admission parkableTurn(String key) {
        Admission admitted = store.insertTurnCommand(TENANT, "SUBMIT_TURN", key, "digest-" + key,
                sessionId, List.of(Map.of("type", "text", "text", "hello")),
                "sha256:" + "c".repeat(64), "actor");
        store.claimTurn(TENANT, sessionId, admitted.turnId(), OWNER, Duration.ofMinutes(1));
        store.recordAdmission(TENANT, sessionId, admitted.turnId(), OWNER, "epoch-" + key, 0);
        String prompt = store.findTurn(TENANT, sessionId, admitted.turnId()).orElseThrow().promptId();
        jdbc.update("INSERT INTO ma_session_head ("
                        + " tenant_id, session_id, harness_session_id, head_kind, state,"
                        + " activation_phase, writer_generation, journal_revision, committed_sequence,"
                        + " activation_epoch, compacted_through_revision, wake_seal_revision,"
                        + " wake_seal_parked_prompt_id, wake_seal_parked_until,"
                        + " wake_seal_parked_approval_revision, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 'MANAGED_SESSION', 'SEALED', 'released', 1, 1, 1, 0, 0,"
                        + " 1, ?, ?, 0, 1, 1)",
                TENANT, sessionId, sessionId, prompt, store.databaseNow() + 60_000L);
        jdbc.update("INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id, revision,"
                        + " gmt_create, record_kind, state, action_id, action_version, options_json, prompt_id)"
                        + " VALUES (?, ?, 'action', ?, 1, 1, 'ACTION', 'requested', ?, 1, ?, ?)",
                TENANT, sessionId, ACTION_ID, ACTION_ID,
                "{\"inputRevision\":1,\"policyRevision\":\"p1\",\"expiresAt\":9999999999}", prompt);
        return admitted;
    }
}
