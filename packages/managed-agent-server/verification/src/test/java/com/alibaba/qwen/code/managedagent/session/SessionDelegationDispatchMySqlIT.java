package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.MySqlLockProbe;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Row;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.NullSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.TestContext;
import org.springframework.test.context.TestExecutionListeners;
import org.springframework.test.context.support.AbstractTestExecutionListener;
import org.springframework.test.context.support.DirtiesContextTestExecutionListener;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
@TestExecutionListeners(listeners = SessionDelegationDispatchMySqlIT.OwnedDatabaseCleanup.class,
        mergeMode = TestExecutionListeners.MergeMode.MERGE_WITH_DEFAULTS)
class SessionDelegationDispatchMySqlIT extends SessionDelegationDispatchTest {
    private static final int ROUNDS = 12;
    private static IsolatedManagedSchemaMySqlTestDatabase database;

    @DynamicPropertySource
    static void nativeDatabase(DynamicPropertyRegistry registry) {
        // Cached sibling Spring contexts run unmocked sessionWorktreeScheduler ticks against the shared DB.
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        var source = (DriverManagerDataSource) database.source();
        registry.add("spring.datasource.url", source::getUrl);
        registry.add("spring.datasource.username", source::getUsername);
        registry.add("spring.datasource.password", source::getPassword);
        registry.add("spring.datasource.driver-class-name", () -> "com.mysql.cj.jdbc.Driver");
    }

    static class OwnedDatabaseCleanup extends AbstractTestExecutionListener {
        @Override
        public int getOrder() {
            // After-class listeners run in reverse order: stop Spring before dropping its database.
            return DirtiesContextTestExecutionListener.ORDER - 1;
        }

        @Override
        public void afterTestClass(TestContext testContext) {
            var owned = database;
            database = null;
            if (owned != null) {
                owned.close();
            }
        }
    }

    @Test
    void taskDeliveryAllowsAnotherReaderOfTheSameStorage(@TempDir Path temp) throws Exception {
        var env = localWorktreeEnv(temp, false);
        try {
            deliverWorktree(env, env.parent(), RUN, "Deliver");
            var other = new TransactionTemplate(transactions);
            other.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
            new TransactionTemplate(transactions).executeWithoutResult(status -> {
                assertThat(taskSha(taskService(), env.parent(), RUN)).isNotBlank();
                // Probe both locks while the detail transaction is still open, without timing a race.
                other.executeWithoutResult(reader -> assertThat(jdbc.queryForList(
                        "SELECT 1 FROM ma_storage s JOIN ma_storage_owner o ON o.physical_id = s.physical_id"
                        + " WHERE s.tenant_id = ? AND s.storage_id = (SELECT storage_id FROM ma_workspace"
                        + " WHERE tenant_id = ? AND workspace_id = ?) FOR SHARE NOWAIT",
                        Integer.class, tenant, tenant, env.workspace())).containsExactly(1));
            });
        } finally {
            ReflectionTestUtils.invokeMethod(env.service(), "stop");
        }
    }

    @Override
    void completeDelivery(String parent, String target, Runnable completion) throws Exception {
        var order = List.of(parent, target).stream().sorted().toList();
        String lock = "SELECT 1 FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE";
        long deadlocks = MySqlLockProbe.innodbDeadlocks(jdbc);
        try (var pool = Executors.newSingleThreadExecutor()) {
            Future<?> delivery = new TransactionTemplate(transactions).execute(status -> {
                // Pause follow-up admission after its first lock. Delivery must leave the second row free.
                jdbc.queryForList(lock, tenant, order.getFirst());
                var pending = waiting(pool, Executors.callable(completion));
                jdbc.queryForList(lock + " NOWAIT", tenant, order.getLast());
                return pending;
            });
            delivery.get(30, TimeUnit.SECONDS);
        }
        assertThat(MySqlLockProbe.innodbDeadlocks(jdbc)).isEqualTo(deadlocks);
    }

    @ParameterizedTest
    @NullSource
    @ValueSource(ints = 100)
    void aFollowUpWaitsForTheTenantThrottleBeforeLockingSessions(Integer cap) throws Exception {
        String source = session("ws-a", "default");
        String target = session("ws-b", "default");
        idle(target);
        followUp(source, RUN, "ws-b", target);
        jdbc.update("INSERT INTO ma_ops_tenant_throttle (tenant_id, max_active_turns, reason, operator_principal,"
                + " last_audit_id, gmt_create, gmt_modified) VALUES (?, ?, 'test', 'operator', 'audit', 1, 1)", tenant, cap);
        long deadlocks = MySqlLockProbe.innodbDeadlocks(jdbc);
        try (var pool = Executors.newSingleThreadExecutor()) {
            Future<Row> pending = new TransactionTemplate(transactions).execute(status -> {
                // Pause an ordinary submission after its first lock, before it needs the target Session.
                jdbc.queryForList("SELECT 1 FROM ma_ops_tenant_throttle WHERE tenant_id = ? FOR UPDATE", tenant);
                var followUp = waiting(pool, () -> dispatches.settle(tenant, source, RUN));
                sessions.submitTurn(tenant, OWNER, "ordinary", target, List.of(new InputBlock("input_text", "Go on")));
                return followUp;
            });
            assertThatThrownBy(() -> pending.get(30, TimeUnit.SECONDS)).cause()
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode())
                            .isEqualTo(SessionDelegationService.UNSETTLED));
        }
        assertThat(MySqlLockProbe.innodbDeadlocks(jdbc)).isEqualTo(deadlocks);
        assertThat(turnsOf(target)).hasSize(2);
        assertThat(delegations.find(tenant, source, RUN)).isNull();
        idle(target);
        Row answer = dispatches.settle(tenant, source, RUN);
        assertThat(turnsOf(target)).hasSize(3).last().isEqualTo(answer.targetTurnId());
    }

    @Test
    void aDispatchWaitingOnTheSourceSeesTheCommittedPolicyChange() throws Exception {
        String session = delegating();
        idle(session);
        try (var pool = Executors.newSingleThreadExecutor()) {
            Future<Row> answer = new TransactionTemplate(transactions).execute(status -> {
                sessions.changeWebShellSessionApproval(tenant, OWNER, session, "widen", "yolo", 0);
                return waiting(pool, () -> dispatches.settle(tenant, session, RUN));
            });
            assertThat(answer.get(30, TimeUnit.SECONDS).failureCode()).isEqualTo("delegation_approval_mode");
        }
        assertThat(sessionsOf("ws-b")).isEmpty();
    }

    @Test
    void aStopWaitsForTheDispatchThatIsAheadOfIt() throws Exception {
        String session = delegating();
        try (var pool = Executors.newSingleThreadExecutor()) {
            Future<Boolean> stop = new TransactionTemplate(transactions).execute(status -> {
                create(session);
                return waiting(pool, () -> stop(session));
            });
            assertThat(stop.get(30, TimeUnit.SECONDS)).isFalse();
        }
        Row row = delegations.find(tenant, session, RUN);
        assertThat(sessionsOf("ws-b")).containsExactly(row.targetSessionId());
    }

    @Test
    void aStopTakesOverFromADispatchThatFails() throws Exception {
        String session = delegating();
        try (var pool = Executors.newSingleThreadExecutor()) {
            Future<Boolean> stop = new TransactionTemplate(transactions).execute(status -> {
                create(session);
                status.setRollbackOnly();
                return waiting(pool, () -> stop(session));
            });
            assertThat(stop.get(30, TimeUnit.SECONDS)).isTrue();
        }
        assertThat(delegations.find(tenant, session, RUN).hasTarget()).isFalse();
        assertThat(sessionsOf("ws-b")).isEmpty();
    }

    @Test
    void aDispatchLeavesNothingBehindAStopThatIsAheadOfIt() throws Exception {
        String session = delegating();
        try (var pool = Executors.newSingleThreadExecutor()) {
            Future<?> creation = new TransactionTemplate(transactions).execute(status -> {
                assertThat(stop(session)).isTrue();
                return waiting(pool, () -> {
                    create(session);
                    return null;
                });
            });
            assertThatThrownBy(() -> creation.get(30, TimeUnit.SECONDS)).cause()
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode())
                            .isEqualTo(SessionDelegationStore.ALREADY_RECORDED));
        }
        assertThat(sessionsOf("ws-b")).isEmpty();
        assertThat(dispatches.settle(tenant, session, RUN).hasTarget()).isFalse();
    }

    @Test
    void competingDispatchesAndAStopAgreeOnOneAnswer() throws Exception {
        long deadlocks = MySqlLockProbe.innodbDeadlocks(jdbc);
        int targets = 0;
        for (int round = 0; round < ROUNDS; round++) {
            String session = delegating();
            boolean stops = round % 2 == 0;
            List<Object> answers = race(() -> dispatches.settle(tenant, session, RUN),
                    () -> dispatches.settle(tenant, session, RUN),
                    () -> stops ? stop(session) : dispatches.settle(tenant, session, RUN));
            Row row = delegations.find(tenant, session, RUN);
            targets += row.hasTarget() ? 1 : 0;
            assertThat(sessionsOf("ws-b")).hasSize(targets);
            if (row.hasTarget()) {
                assertThat(sessionsOf("ws-b")).contains(row.targetSessionId());
            }
            assertThat(answers).filteredOn(Row.class::isInstance).allSatisfy(answer ->
                    assertThat(((Row) answer).targetSessionId()).isEqualTo(row.targetSessionId()));
        }
        assertThat(targets).isGreaterThanOrEqualTo(ROUNDS / 2);
        assertThat(MySqlLockProbe.innodbDeadlocks(jdbc)).isEqualTo(deadlocks);
    }

    @Test
    void competingFollowUpsAndAStopLeaveAtMostOneTurnEach() throws Exception {
        long deadlocks = MySqlLockProbe.innodbDeadlocks(jdbc);
        String target = session("ws-b", "default");
        int turns = 1;
        for (int round = 0; round < ROUNDS; round++) {
            idle(target);
            String session = session("ws-a", "default");
            followUp(session, RUN, "ws-b", target);
            boolean stops = round % 2 == 0;
            List<Object> answers = race(() -> dispatches.settle(tenant, session, RUN),
                    () -> dispatches.settle(tenant, session, RUN),
                    () -> stops ? stop(session) : dispatches.settle(tenant, session, RUN));
            Row row = delegations.find(tenant, session, RUN);
            turns += row.hasTarget() ? 1 : 0;
            assertThat(turnsOf(target)).hasSize(turns);
            if (row.hasTarget()) {
                assertThat(turnsOf(target)).last().isEqualTo(row.targetTurnId());
            }
            assertThat(answers).filteredOn(Row.class::isInstance).allSatisfy(answer ->
                    assertThat(((Row) answer).targetTurnId()).isEqualTo(row.targetTurnId()));
        }
        assertThat(turns).isGreaterThan(ROUNDS / 2);
        assertThat(sessionsOf("ws-b")).containsExactly(target);
        assertThat(MySqlLockProbe.innodbDeadlocks(jdbc)).isEqualTo(deadlocks);
    }

    @Test
    void followUpAndOrdinarySubmitToTheSourceKeepAdmissionLockOrderUnderThrottle() throws Exception {
        long deadlocks = MySqlLockProbe.innodbDeadlocks(jdbc);
        String source = session("ws-a", "default");
        idle(source);
        turnBy(source, ASKER);
        idle(source);
        String target = session("ws-b", "default");
        idle(target);
        followUp(source, RUN, "ws-b", target);
        long now = System.currentTimeMillis();
        jdbc.update("INSERT INTO ma_ops_tenant_throttle (tenant_id, max_active_turns, expires_at, reason,"
                        + " operator_principal, last_audit_id, gmt_create, gmt_modified)"
                        + " VALUES (?, 1000, ?, 'lock order test', 'test', 'test', ?, ?)",
                tenant, now + 600_000L, now, now);
        List<Map<String, Object>> input = List.of(Map.of("type", "text", "text", "Ordinary admission"));
        try (var pool = Executors.newSingleThreadExecutor()) {
            String[] ordinaryTurn = new String[1];
            Future<Row> answer = new TransactionTemplate(transactions).execute(status -> {
                jdbc.queryForList("SELECT 1 FROM ma_ops_tenant_throttle WHERE tenant_id = ? FOR UPDATE", tenant);
                Future<Row> delegated = waiting(pool, () -> dispatches.settle(tenant, source, RUN));
                ordinaryTurn[0] = store.insertTurnCommand(tenant, "SUBMIT_TURN", UUID.randomUUID().toString(),
                        "digest", source, input, "digest", OWNER).turnId();
                return delegated;
            });
            assertThat(ordinaryTurn[0]).isNotBlank();
            assertThat(answer.get(30, TimeUnit.SECONDS).targetSessionId()).isEqualTo(target);
        }
        assertThat(turnsOf(source)).hasSize(3);
        assertThat(turnsOf(target)).hasSize(2);
        assertThat(MySqlLockProbe.innodbDeadlocks(jdbc)).isEqualTo(deadlocks);
    }

    @Test
    void oppositeDelegationsDoNotDeadlock() throws Exception {
        long deadlocks = MySqlLockProbe.innodbDeadlocks(jdbc);
        for (int round = 0; round < ROUNDS; round++) {
            List<Callable<Object>> work = new ArrayList<>();
            for (int each = 0; each < 2; each++) {
                String forth = session("ws-a", "default");
                delegate(forth, RUN, "ws-b", "sent", promptOf(forth));
                String back = session("ws-b", "default");
                delegate(back, RUN, "ws-a", "sent", promptOf(back));
                work.add(() -> dispatches.settle(tenant, forth, RUN));
                work.add(() -> dispatches.settle(tenant, back, RUN));
            }
            assertThat(race(work.toArray(Callable[]::new))).allSatisfy(answer ->
                    assertThat(((Row) answer).hasTarget()).isTrue());
        }
        assertThat(MySqlLockProbe.innodbDeadlocks(jdbc)).isEqualTo(deadlocks);
    }

    private void create(String session) {
        sessions.createDelegatedSession(tenant, OWNER, defaultOrigin(session, "ws-b"),
                new WorkspaceSelection("ws-b", "."), "Title", "Prompt", "default");
    }

    private boolean stop(String session) {
        return delegations.recordWithoutTarget(tenant, session, RUN, SessionDelegationStore.STOP_REQUESTED, null);
    }

    /** Starts {@code work} and returns once it waits for a lock of the calling transaction. */
    private <T> Future<T> waiting(ExecutorService pool, Callable<T> work) {
        Future<T> result = pool.submit(work);
        try {
            MySqlLockProbe.awaitLockWaits(jdbc, jdbc.queryForObject("SELECT DATABASE()", String.class), 1,
                    "the other side of the delegation");
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(error);
        }
        return result;
    }

    @SafeVarargs
    private static List<Object> race(Callable<Object>... work) throws Exception {
        var start = new CyclicBarrier(work.length);
        try (var pool = Executors.newFixedThreadPool(work.length)) {
            List<Future<Object>> running = new ArrayList<>();
            for (Callable<Object> each : work) {
                running.add(pool.submit(() -> {
                    start.await();
                    return each.call();
                }));
            }
            List<Object> answers = new ArrayList<>();
            for (Future<Object> each : running) {
                answers.add(each.get(60, TimeUnit.SECONDS));
            }
            return answers;
        }
    }
}
