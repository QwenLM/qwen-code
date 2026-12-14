package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChildWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceOperatorRecoveryStore;
import com.alibaba.qwen.code.runtimebroker.*;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation.Mode;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.*;

/** Same physical-holder assertions run on Spring/H2 and the MySQL integration channel. */
public final class WorkspaceRecoveryContract {
    private WorkspaceRecoveryContract() { }

    public static void verifyMountFence(DataSource source, JdbcTemplate jdbc, ManagedAgentStore store,
            JdbcWorkspaceExecutionStore authority) {
        var fixture = new Fixture(source, jdbc, store);
        var session = fixture.runtime("mount-fence").session();
        var workspace = fixture.session.workspace();
        var leases = new JdbcRuntimeSessionRepository(source).mountOperations();
        var old = leases.begin(session.getSession(), session.getBindingId(), session.getRuntimeGeneration(),
                Mode.ACQUIRE, "old", Duration.ofMinutes(1));
        var stale = session.withMountOperation(old.id());
        leases.finish(old, false);
        var current = leases.begin(session.getSession(), session.getBindingId(), session.getRuntimeGeneration(),
                Mode.ACQUIRE, "new", Duration.ofMinutes(1));
        var successor = session.withMountOperation(current.id());
        authority.claim(workspace, successor);
        assertThatThrownBy(() -> authority.releaseMount(workspace, stale)).hasMessageContaining("no longer owns");
        assertThat(authority.isHeld(workspace, session)).isTrue();
        authority.releaseMount(workspace, successor);
        assertThatThrownBy(() -> authority.claim(workspace, stale)).hasMessageContaining("no longer owns");
        assertThat(authority.isHeld(workspace, session)).isFalse();
        leases.finish(current, false);
    }

    public static void verifySharedExecution(DataSource source, JdbcTemplate jdbc, ManagedAgentStore store,
            JdbcWorkspaceExecutionStore authority) throws Exception {
        var fixture = new Fixture(source, jdbc, store);
        var first = fixture.runtime("first");
        var transaction = new org.springframework.transaction.support.TransactionTemplate(
                new org.springframework.jdbc.datasource.DataSourceTransactionManager(source));
        var created = transaction.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(fixture.tenant)
                .actorId("actor")
                .idempotencyKey("neighbor")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build()));
        var second = fixture.runtime("second", created.sessionId());
        var other = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, new org.springframework.jdbc.datasource.DataSourceTransactionManager(source)));
        var start = new java.util.concurrent.CyclicBarrier(2);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var a = pool.submit(() -> {
                start.await(5, TimeUnit.SECONDS);
                authority.claim(fixture.session.workspace(), first.session());
                return true;
            });
            var b = pool.submit(() -> {
                start.await(5, TimeUnit.SECONDS);
                other.claim(fixture.session.workspace(), second.session());
                return true;
            });
            assertThat(a.get(10, TimeUnit.SECONDS)).isTrue();
            assertThat(b.get(10, TimeUnit.SECONDS)).isTrue();
        }
        authority.beginRewind(fixture.session.workspace(), first.session());
        other.assertHeld(fixture.session.workspace(), second.session());
        other.beginRewind(fixture.session.workspace(), second.session());
        assertThat(authority.hasPendingRewind(first.session())).isTrue();
        assertThat(authority.hasPendingRewind(second.session())).isTrue();
        var children = new JdbcChildWorkspaceStore(jdbc,
                new org.springframework.jdbc.datasource.DataSourceTransactionManager(source));
        var admitted = children.admit(fixture.tenant, fixture.session.sessionId(), UUID.randomUUID().toString(),
                fixture.session.workspace(), System.currentTimeMillis());
        var maintenance = children.claim(admitted, "maintenance", System.currentTimeMillis(), 60_000);
        assertThatThrownBy(() -> authority.holdForMaintenance(fixture.session.workspace(), maintenance.childWorkspaceId(), 1))
                .isInstanceOf(RuntimeBrokerException.class);
        authority.release(fixture.session.workspace(), first.session());
        assertThat(authority.hasPendingRewind(first.session())).isFalse();
        assertThat(authority.hasPendingRewind(second.session())).isTrue();
        other.endRewind(fixture.session.workspace(), second.session());
        // A locally released lifecycle row does not prove its physical membership ended.
        fixture.sessions.compareAndSet(second.session(), second.session().withState(RuntimeSessionRecord.State.RELEASED, Instant.now()));
        assertThatThrownBy(() -> authority.holdForMaintenance(fixture.session.workspace(), maintenance.childWorkspaceId(), 1))
                .isInstanceOf(RuntimeBrokerException.class);
        authority.assertHeld(fixture.session.workspace(), second.session());
        authority.release(fixture.session.workspace(), second.session());
        String step = authority.holdForMaintenance(fixture.session.workspace(), maintenance.childWorkspaceId(), 1);
        assertThatThrownBy(() -> other.claim(fixture.session.workspace(), first.session())).isInstanceOf(RuntimeBrokerException.class);
        authority.releaseMaintenance(fixture.session.workspace(), maintenance.childWorkspaceId(), 1, step);
        authority.claim(fixture.session.workspace(), first.session());
        authority.beginRewind(fixture.session.workspace(), first.session());
        authority.endRewind(fixture.session.workspace(), first.session());
        authority.assertHeld(fixture.session.workspace(), first.session());
    }

    public static void verifyOperatorPrepare(DataSource source, JdbcTemplate jdbc, ManagedAgentStore store,
            JdbcWorkspaceExecutionStore authority) throws Exception {
        var fixture = new Fixture(source, jdbc, store);
        var original = fixture.runtime("operator");
        authority.claim(fixture.session.workspace(), original.session());
        String callId = UUID.randomUUID().toString();
        var prepared = fixture.executions.findOrCreate(ToolExecutionRecord.prepared(callId,
                UUID.randomUUID().toString(), original.binding().getBindingId(),
                original.binding().getGeneration(), fixture.session.sessionId(),
                original.session().getRuntimeSessionId(), "turn", "call", "digest",
                Map.of("sessionId", original.session().getRuntimeSessionId(), "promptId", "turn",
                        "callId", "call", "argsDigest", "digest", "runtimeProtocol", 3,
                        "inputDigest", "digest", "dispatchMode", "deferred")));
        var dispatched = fixture.executions.claimDispatch(prepared.getExecutionCallId(),
                "dispatcher", Duration.ofMinutes(1));
        assertThat(dispatched).isNotNull();
        assertThat(fixture.executions.compareAndSet(dispatched,
                dispatched.withResult(Map.of("executionStatus", "success", "responseParts", List.of(),
                        "capture", Map.of("captureStatus", "partial", "captureReason", "producer_lost")),
                        1, Instant.now()), "dispatcher", dispatched.getDispatchGeneration())).isNotNull();
        var recovery = new WorkspaceOperatorRecoveryStore(jdbc,
                new org.springframework.jdbc.datasource.DataSourceTransactionManager(source),
                fixture.bindings, new com.fasterxml.jackson.databind.ObjectMapper());
        var inspection = recovery.inspect(original.binding().getBindingId(), original.binding().getGeneration());
        assertThat(inspection.captureReason()).isEqualTo("producer_lost");
        assertThat(inspection.eligibleForPrepare()).isTrue();
        Instant beforePrepare = Instant.now();
        String recoveryId;
        try (var pool = Executors.newSingleThreadExecutor(); var connection = source.getConnection()) {
            connection.setAutoCommit(false);
            try (var lock = connection.prepareStatement("SELECT tenant_id FROM ma_tenant_guard"
                    + " WHERE tenant_id = ? AND guard_domain = 'runtime_placement' FOR UPDATE")) {
                lock.setString(1, fixture.tenant);
                try (var rows = lock.executeQuery()) {
                    assertThat(rows.next()).isTrue();
                }
            }
            var started = new CountDownLatch(1);
            var pending = pool.submit(() -> {
                started.countDown();
                return recovery.prepare(original.binding().getBindingId(),
                        original.binding().getGeneration(), inspection.holderKey(), "operator", "incident");
            });
            try {
                assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
                assertThatThrownBy(() -> pending.get(100, TimeUnit.MILLISECONDS))
                        .isInstanceOf(java.util.concurrent.TimeoutException.class);
            } finally {
                connection.commit();
            }
            recoveryId = pending.get(5, TimeUnit.SECONDS);
        }
        assertThat(recovery.operation(recoveryId).preparedAt())
                .isBetween(beforePrepare.minusSeconds(1), Instant.now());
        assertThat(recovery.prepare(original.binding().getBindingId(),
                original.binding().getGeneration(), inspection.holderKey(), "operator", "incident"))
                .isEqualTo(recoveryId);
        var fenced = fixture.bindings.findById(original.binding().getBindingId());
        assertThat(fenced.getState()).isEqualTo(RuntimeBindingRecord.State.OPERATOR_RECOVERY);
        var claimed = fixture.bindings.claimOperation(fenced.getBindingId(),
                "fence-test", Duration.ofSeconds(10));
        assertThat(claimed).isNotNull();
        assertThatThrownBy(() -> fixture.bindings.compareAndSet(claimed,
                claimed.withState(RuntimeBindingRecord.State.READY, claimed.getLease(), Instant.now())))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> fixture.bindings.compareAndSet(claimed,
                claimed.withRecoveryEvidence(
                        evidence(claimed, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                        null, Instant.now())))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("stopped-writer");
        fixture.bindings.releaseOperation(claimed.getBindingId(), "fence-test",
                claimed.getOperationGeneration());
        var scope = original.binding().getRequest().getScope();
        var renamedWorkspace = new RuntimeScope(scope.getTenantId(), "renamed-workspace",
                scope.getWorkspaceGeneration(), scope.getCanonicalCwd(),
                scope.getCapabilityDigest(), scope.getIsolationClass());
        assertThatThrownBy(() -> fixture.bindings.findOrCreate(new RuntimeProvisionRequest(
                renamedWorkspace, "other-session", "local-process", "other-storage")))
                .isInstanceOf(RuntimeBrokerException.class);
        var renamedDirectory = new RuntimeScope(scope.getTenantId(), "renamed-workspace",
                scope.getWorkspaceGeneration(), "/other-directory",
                scope.getCapabilityDigest(), scope.getIsolationClass());
        assertThatThrownBy(() -> fixture.bindings.findOrCreate(new RuntimeProvisionRequest(
                renamedDirectory, "other-session", "local-process",
                original.binding().getRequest().getStorageId())))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(fixture.bindings.findRecoveryCandidates("local-process", null, 100))
                .noneMatch(candidate -> candidate.getBindingId().equals(fenced.getBindingId()));
        assertThatThrownBy(() -> authority.release(fixture.session.workspace(), original.session()))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation"
                + " WHERE operation_kind = 'WORKSPACE_OPERATOR_RECOVERY' AND target_id = ?", Long.class, original.binding().getBindingId())).isEqualTo(1);
        var lostClaim = fixture.bindings.claimOperation(fenced.getBindingId(),
                "loss-test", Duration.ofSeconds(10));
        var lost = fixture.bindings.compareAndSet(lostClaim,
                lostClaim.withRecoveryEvidence(
                        evidence(lostClaim, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                        evidence(lostClaim, RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED),
                        Instant.now()));
        fixture.bindings.releaseOperation(lost.getBindingId(), "loss-test",
                lost.getOperationGeneration());
        assertThat(fixture.bindings.findRecoveryCandidates("local-process", null, 100))
                .noneMatch(candidate -> candidate.getBindingId().equals(lost.getBindingId()));
        jdbc.update("DELETE FROM ma_operation WHERE operation_kind = 'WORKSPACE_OPERATOR_RECOVERY' AND operation_id = ?", recoveryId);
        assertThat(fixture.bindings.findRecoveryCandidates("local-process", null, 100))
                .anyMatch(candidate -> candidate.getBindingId().equals(lost.getBindingId()));

        var blockedFixture = new Fixture(source, jdbc, store);
        var blocked = blockedFixture.runtime("blocked").binding();
        assertThat(blockedFixture.bindings.compareAndSet(blocked,
                blocked.withState(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                        blocked.getLease(), Instant.now()))).isNotNull();
        var blockedScope = blocked.getRequest().getScope();
        var otherWorkspace = new RuntimeScope(blockedScope.getTenantId(), "renamed-workspace",
                blockedScope.getWorkspaceGeneration(), "/other-directory",
                blockedScope.getCapabilityDigest(), blockedScope.getIsolationClass());
        assertThatThrownBy(() -> blockedFixture.bindings.findOrCreate(new RuntimeProvisionRequest(
                otherWorkspace, "other-session", "local-process",
                blocked.getRequest().getStorageId())))
                .isInstanceOf(RuntimeBrokerException.class);

        for (var state : List.of(RuntimeBindingRecord.State.DRAINING,
                RuntimeBindingRecord.State.RECOVERY_BLOCKED)) {
            var stateFixture = new Fixture(source, jdbc, store);
            var stateRuntime = stateFixture.runtime(state.name());
            authority.claim(stateFixture.session.workspace(), stateRuntime.session());
            var stateExecution = stateFixture.executions.findOrCreate(ToolExecutionRecord.prepared(
                    UUID.randomUUID().toString(), UUID.randomUUID().toString(),
                    stateRuntime.binding().getBindingId(), stateRuntime.binding().getGeneration(),
                    stateFixture.session.sessionId(), stateRuntime.session().getRuntimeSessionId(),
                    "turn", "call", "digest", Map.of(
                            "sessionId", stateRuntime.session().getRuntimeSessionId(),
                            "promptId", "turn", "callId", "call", "argsDigest", "digest",
                            "toolName", "run_shell_command")));
            var dispatch = stateFixture.executions.claimDispatch(stateExecution.getExecutionCallId(),
                    "dispatcher", Duration.ofMinutes(1));
            assertThat(stateFixture.executions.compareAndSet(dispatch,
                    dispatch.withResult(Map.of("executionStatus", "success", "responseParts", List.of(),
                            "capture", Map.of("captureStatus", "partial",
                                    "captureReason", "producer_lost")), 1, Instant.now()),
                    "dispatcher", dispatch.getDispatchGeneration())).isNotNull();
            assertThat(stateFixture.bindings.compareAndSet(stateRuntime.binding(),
                    stateRuntime.binding().withState(state, stateRuntime.binding().getLease(),
                            Instant.now()))).isNotNull();
            var stateRecovery = new WorkspaceOperatorRecoveryStore(jdbc,
                    new org.springframework.jdbc.datasource.DataSourceTransactionManager(source),
                    stateFixture.bindings, new com.fasterxml.jackson.databind.ObjectMapper());
            var stateInspection = stateRecovery.inspect(stateRuntime.binding().getBindingId(),
                    stateRuntime.binding().getGeneration());
            assertThat(stateInspection.eligibleForPrepare()).isTrue();
            stateRecovery.prepare(stateRuntime.binding().getBindingId(),
                    stateRuntime.binding().getGeneration(), stateInspection.holderKey(),
                    "operator", "incident");
            assertThat(stateFixture.bindings.findById(stateRuntime.binding().getBindingId()).getState())
                    .isEqualTo(RuntimeBindingRecord.State.OPERATOR_RECOVERY);
        }
    }

    public static void verify(DataSource source, JdbcTemplate jdbc, ManagedAgentStore store,
            JdbcWorkspaceExecutionStore authority) throws Exception {
        var fixture = new Fixture(source, jdbc, store);
        var original = fixture.runtime("original");
        var rival = fixture.runtime("rival");
        authority.claim(fixture.session.workspace(), original.session());
        var execution = fixture.bindings.admitExecution(fixture.sessions, fixture.executions,
                ToolExecutionRecord.prepared(fixture.tenant, fixture.tenant, original.binding().getBindingId(),
                        original.binding().getGeneration(), fixture.session.sessionId(), original.session().getRuntimeSessionId(),
                        "turn", "call", "digest", Map.of("sessionId", original.session().getRuntimeSessionId(),
                                "promptId", "turn", "callId", "call", "argsDigest", "digest")));
        var lost = fixture.lose(original.binding());
        assertThatThrownBy(() -> authority.releaseLost(lost)).isInstanceOf(RuntimeBrokerException.class);
        authority.assertHeld(fixture.session.workspace(), original.session());
        assertThat(fixture.bindings.recoverLost(fixture.sessions, fixture.executions, lost).getState())
                .isEqualTo(RuntimeBindingRecord.State.LOST);
        assertThat(fixture.executions.findByExecutionCallId(execution.getExecutionCallId()).getState())
                .isEqualTo(ToolExecutionRecord.State.ABANDONED);
        assertThatThrownBy(() -> fixture.bindings.completeSessionRelease(fixture.sessions, original.session()))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> authority.release(fixture.session.workspace(), original.session()))
                .isInstanceOf(RuntimeBrokerException.class);

        // Admit the independent maintenance work while its parent still
        // names the original storage. Its live claim survives the later
        // registry change; that change cannot authorize a new child.
        // Unique per run: the contract may run twice against one database.
        var childStore = new JdbcChildWorkspaceStore(jdbc,
                new org.springframework.jdbc.datasource.DataSourceTransactionManager(source));
        var admitted = childStore.admit(fixture.tenant, fixture.session.sessionId(), UUID.randomUUID().toString(),
                fixture.session.workspace(), System.currentTimeMillis());
        var claimed = childStore.claim(admitted, "maintenance-owner", System.currentTimeMillis(), 60_000);
        assertThat(claimed).isNotNull();

        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", fixture.tenant);
        jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 2 WHERE session_id = ?",
                fixture.session.sessionId());
        jdbc.update("UPDATE ma_workspace SET storage_id = 'changed', workspace_generation = 2,"
                + " state = 'REMOVED' WHERE tenant_id = ? AND workspace_id = ?", fixture.tenant,
                fixture.session.workspace().getWorkspaceId());
        assertThatThrownBy(() -> authority.authorize(fixture.session)).isInstanceOf(RuntimeBrokerException.class);
        var absentMounts = new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties();
        var resolver = new WorkspaceRuntimeResolver(store, authority, absentMounts);
        assertThatThrownBy(() -> resolver.resolve(fixture.session.sessionId())).isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> childStore.admit(fixture.tenant, fixture.session.sessionId(), UUID.randomUUID().toString(),
                fixture.session.workspace(), System.currentTimeMillis())).isInstanceOf(RuntimeBrokerException.class);

        fixture.bindings.releaseOperation(lost.getBindingId(), "fixture", lost.getOperationGeneration());
        var nextClaim = fixture.bindings.claimOperation(lost.getBindingId(), "restored", Duration.ofMinutes(2));
        assertThatThrownBy(() -> authority.releaseLost(lost)).isInstanceOf(RuntimeBrokerException.class);
        authority.assertHeld(fixture.session.workspace(), original.session());
        authority.releaseLost(nextClaim);
        assertThat(fixture.bindings.findById(lost.getBindingId()).getState()).isEqualTo(RuntimeBindingRecord.State.LOST);
        assertThat(fixture.sessions.countActiveByBinding(lost.getBindingId(), lost.getGeneration())).isEqualTo(1);

        // A child Workspace maintenance hold (#13753 I1) is not the lost
        // binding's: a retried release passes it by and leaves it held.
        String maintenance = claimed.childWorkspaceId();
        String maintenanceStep = authority.holdForMaintenance(fixture.session.workspace(), maintenance, 1);
        authority.releaseLost(nextClaim);
        assertThat(jdbc.queryForList("SELECT maintenance_id FROM ma_storage_owner"
                + " WHERE maintenance_id = ? AND holder_id IS NOT NULL", String.class, maintenance))
                .containsExactly(maintenance);
        assertThatThrownBy(() -> authority.claim(fixture.session.workspace(), rival.session()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_busy"));
        authority.releaseMaintenance(fixture.session.workspace(), maintenance, 1, maintenanceStep);

        // The first clear is committed. Retry after a new holder arrives must not erase it.
        authority.claim(fixture.session.workspace(), rival.session());
        authority.releaseLost(nextClaim);
        authority.assertHeld(fixture.session.workspace(), rival.session());
        assertThatThrownBy(() -> authority.claim(fixture.session.workspace(), original.session()))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(fixture.bindings.finishLostRecovery(fixture.sessions, fixture.executions, nextClaim).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
        authority.assertHeld(fixture.session.workspace(), rival.session());
        assertThat(fixture.sessions.countActiveByBinding(rival.binding().getBindingId(), rival.binding().getGeneration()))
                .isEqualTo(1);
        verifyLateClaim(source, jdbc, store, authority);
    }

    private static void verifyLateClaim(DataSource source, JdbcTemplate jdbc, ManagedAgentStore store,
            JdbcWorkspaceExecutionStore authority) throws Exception {
        var fixture = new Fixture(source, jdbc, store);
        var original = fixture.runtime("late");
        try (var pool = Executors.newSingleThreadExecutor(); var connection = source.getConnection()) {
            connection.setAutoCommit(false);
            try (var lock = connection.prepareStatement("SELECT binding_id FROM ma_runtime_binding WHERE binding_id = ? FOR UPDATE")) {
                lock.setBytes(1, original.binding().getBindingId().getBytes(StandardCharsets.UTF_8));
                try (var rows = lock.executeQuery()) {
                    assertThat(rows.next()).isTrue();
                }
            }
            var started = new CountDownLatch(1);
            var pending = pool.submit(() -> {
                started.countDown();
                authority.claim(fixture.session.workspace(), original.session());
            });
            assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
            assertThatThrownBy(() -> pending.get(100, TimeUnit.MILLISECONDS)).isInstanceOf(java.util.concurrent.TimeoutException.class);
            try (var lose = connection.prepareStatement("UPDATE ma_runtime_binding SET binding_state = 'LOST',"
                    + " record_version = record_version + 1 WHERE binding_id = ?")) {
                lose.setBytes(1, original.binding().getBindingId().getBytes(StandardCharsets.UTF_8));
                assertThat(lose.executeUpdate()).isEqualTo(1);
            }
            connection.commit();
            assertThatThrownBy(() -> pending.get(5, TimeUnit.SECONDS)).hasCauseInstanceOf(RuntimeBrokerException.class);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE binding_id = ? AND execution_storage_id IS NOT NULL",
                    Long.class, original.binding().getBindingId())).isZero();
        }
    }

    public static final class Fixture {
        public final JdbcRuntimeBindingRepository bindings;
        public final JdbcRuntimeSessionRepository sessions;
        public final JdbcToolExecutionRepository executions;
        public final SessionRecord session;
        public final String tenant;
        private final String workspace;
        private final String storage;

        public Fixture(DataSource source, JdbcTemplate jdbc, ManagedAgentStore store) {
            this(source, jdbc, store, UUID.randomUUID().toString(), "workspace", "storage");
        }

        public Fixture(DataSource source, JdbcTemplate jdbc, ManagedAgentStore store,
                String tenant, String workspace, String storage) {
            this.tenant = tenant;
            this.workspace = workspace;
            this.storage = storage;
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            sessions = new JdbcRuntimeSessionRepository(source);
            executions = new JdbcToolExecutionRepository(source);
            com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage.register(jdbc, tenant, storage);
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                    + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, ?,"
                    + " 'Workspace', ?, ?, 'ACTIVE')", tenant, workspace, storage,
                    WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, ?, ?, 'OPERATOR')", tenant, workspace, "actor".getBytes(StandardCharsets.UTF_8));
            var transaction = new org.springframework.transaction.support.TransactionTemplate(
                    new org.springframework.jdbc.datasource.DataSourceTransactionManager(source));
            var created = transaction.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor")
                    .idempotencyKey("create-" + workspace)
                    .requestDigest("sha256:" + "a".repeat(64))
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection(workspace, "."))
                    .build()));
            session = store.findSessionById(created.sessionId()).orElseThrow();
        }

        public Runtime runtime(String name) {
            return runtime(name, session.sessionId());
        }

        public Runtime runtime(String name, String harnessSessionId) {
            var scope = new RuntimeScope(tenant, workspace, "1", "/original-storage",
                    WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
            var request = new RuntimeProvisionRequest(scope, tenant + name, "local-process", storage);
            var initial = bindings.findOrCreate(request);
            var claim = bindings.claimOperation(initial.getBindingId(), "fixture", Duration.ofMinutes(2));
            var seed = claim.getProvisionSeed();
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            var binding = bindings.compareAndSet(claim, claim.withAttestation(lease,
                    new RuntimeResourceHandle("local-process", 2, Map.of("test", tenant + name)), Instant.now(), Instant.now()));
            var acquiring = bindings.admitSession(sessions, new RuntimeSessionRecord(
                    new RuntimeSession(harnessSessionId, tenant + name, "bootstrap", scope), binding.getBindingId(),
                    binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
            return new Runtime(binding, sessions.compareAndSet(acquiring,
                    acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        }

        public RuntimeBindingRecord lose(RuntimeBindingRecord binding) {
            return bindings.compareAndSet(binding, binding.withRecoveryEvidence(
                    evidence(binding, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                    evidence(binding, RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED), Instant.now()));
        }
    }

    public static RuntimeRecoveryEvidence evidence(RuntimeBindingRecord binding, RuntimeRecoveryEvidence.Fact fact) {
        var seed = binding.getProvisionSeed();
        return new RuntimeRecoveryEvidence(seed.getProvisionRequestId() + fact, fact, "test-reboot", Instant.now(),
                "original-test-host-boot", seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation(),
                seed.getLeaseId(), seed.getEpoch(), binding.getResourceHandle());
    }

    public record Runtime(RuntimeBindingRecord binding, RuntimeSessionRecord session) { }
}
