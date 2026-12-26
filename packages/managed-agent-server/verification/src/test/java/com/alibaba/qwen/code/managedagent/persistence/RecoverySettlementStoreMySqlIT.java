package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.MySqlLockProbe;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.transaction.TransactionDefinition;

import javax.sql.DataSource;

import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@Execution(ExecutionMode.SAME_THREAD)
class RecoverySettlementStoreMySqlIT extends RecoverySettlementStoreTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource dataSource() {
        return database.source();
    }

    @ParameterizedTest
    @ValueSource(strings = {"cancel", "fail", "recovery-blocked"})
    void removingThePreReadWouldChangeAnOldSnapshotOwnerDecision(String route) {
        jdbc.update("UPDATE ma_turn SET harness_event_epoch = NULL, is_submission_attempted = FALSE"
                + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?", TENANT, sessionId, turnId);
        transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        transactions.executeWithoutResult(status -> {
            assertThat(turn().dispatchOwner()).isEqualTo(OWNER);
            CompletableFuture.runAsync(() -> transactions.executeWithoutResult(other -> {
                store.releaseTurnLease(TENANT, sessionId, turnId, OWNER);
                assertThat(store.claimTurn(TENANT, sessionId, turnId, "replacement", java.time.Duration.ofMinutes(1))).isPresent();
            })).orTimeout(10, TimeUnit.SECONDS).join();
            assertThat(turn().dispatchOwner()).isEqualTo(OWNER);
            switch (route) {
                case "cancel" -> store.cancelBeforeAdmission(TENANT, sessionId, turnId, "replacement");
                case "fail" -> store.failTurn(TENANT, sessionId, turnId, "replacement", "failure", "failure");
                case "recovery-blocked" -> assertThat(store.failRecoveryBlockedTurn(TENANT, sessionId, turnId, "replacement", "failure")).isFalse();
                default -> throw new IllegalArgumentException(route);
            }
            assertNoFailureEvent();
            assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ? FOR UPDATE",
                    String.class, TENANT, sessionId, turnId)).isEqualTo("RUNNING");
            // The proposed UPDATE-first decision sees the committed owner, unlike requireTurn's snapshot.
            String predicates = route.equals("cancel")
                    ? " AND harness_event_epoch IS NULL AND is_submission_attempted = FALSE"
                    : " AND status IN ('ACCEPTED', 'RUNNING'" + (route.equals("fail") ? ", 'CANCELLING')" : ")");
            assertThat(jdbc.update("UPDATE ma_turn SET status = ? WHERE tenant_id = ? AND session_id = ? AND turn_id = ?"
                    + " AND dispatch_owner = ? AND dispatch_lease_until >= ?" + predicates,
                    route.equals("cancel") ? "CANCELLED" : "FAILED", TENANT, sessionId, turnId, "replacement", System.currentTimeMillis()))
                    .as("candidate would accept a call that the baseline refuses").isEqualTo(1);
            status.setRollbackOnly();
        });
        assertThat(turn().status()).isEqualTo("RUNNING");
        assertThat(turn().dispatchOwner()).isEqualTo("replacement");
    }

    @Test
    void aStaleSnapshotProjectsTheNativeCancellationCommittedMeanwhile() {
        mark();
        transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        CountDownLatch pinned = new CountDownLatch(1);
        CompletableFuture<Void> cancellation = CompletableFuture.runAsync(() -> {
            try {
                assertThat(pinned.await(10, TimeUnit.SECONDS)).isTrue();
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(error);
            }
            cancel();
        });
        transactions.executeWithoutResult(status -> {
            assertThat(turn().status()).isEqualTo("RUNNING");
            pinned.countDown();
            cancellation.orTimeout(10, TimeUnit.SECONDS).join();
            assertThat(turn().status()).as("the read snapshot predates cancellation").isEqualTo("RUNNING");
            assertThat(store.failRecoveryBlockedTurn(TENANT, sessionId, turnId, OWNER, "failure"))
                    .isFalse();
            store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original",
                    List.of(terminal("turn.cancelled", "CANCELLED")));
        });

        assertThat(turn().status()).isEqualTo("CANCELLED");
        assertNoFailureEvent();
    }

    /** Only the batch that ends a Turn takes the Session row (#20962). */
    @Test
    void ordinaryBatchesDoNotWaitForAHeldSessionRowButTheTurnsEndDoes() throws Exception {
        long next = (turn().harnessLastEventId() == null ? 0L : turn().harnessLastEventId()) + 1L;
        var delta = new HarnessEvent(next, "src-" + next,
                new ProjectedEvent("item.output_text.delta", Map.of("text", "hi"), false, null, null, null));
        var end = new HarnessEvent(next + 1, "src-" + (next + 1),
                new ProjectedEvent("turn.completed", Map.of(), true, "COMPLETED", null, null));
        CompletableFuture<Void> ending;
        try (var holder = database.source().getConnection()) {
            holder.setAutoCommit(false);
            try (var statement = holder.prepareStatement(
                    "SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE")) {
                statement.setString(1, TENANT);
                statement.setString(2, sessionId);
                statement.executeQuery().close();
            }
            CompletableFuture.runAsync(() -> transactions.executeWithoutResult(status ->
                    store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original", List.of(delta))))
                    .orTimeout(10, TimeUnit.SECONDS).join();
            ending = CompletableFuture.runAsync(() -> transactions.executeWithoutResult(status ->
                    store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original", List.of(end))));
            assertThatThrownBy(() -> ending.get(1, TimeUnit.SECONDS)).isInstanceOf(TimeoutException.class);
            holder.rollback();
        }
        ending.get(10, TimeUnit.SECONDS);
        assertThat(turn().status()).isEqualTo("COMPLETED");
    }

    /**
     * An ordinary batch locks Turn then stream, retraction locks Session, Turn, then stream, and projection locks
     * only the stream, so no pair closes a cycle (#20962).
     */
    @Test
    void ordinaryBatchesRaceRetractionAndProjectionWithoutDeadlocks() throws Exception {
        ManagedAgentStore proxied = AgentLockContractTest.transactional(store, database.source());
        long deadlocks = MySqlLockProbe.innodbDeadlocks(jdbc);
        long first = (turn().harnessLastEventId() == null ? 0L : turn().harnessLastEventId()) + 1L;
        try (var executor = Executors.newFixedThreadPool(3)) {
            for (long source = first; source < first + 20; source++) {
                long id = source;
                var start = new CountDownLatch(1);
                var batch = executor.submit(() -> {
                    start.await();
                    proxied.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original", List.of(new HarnessEvent(id,
                            "src-" + id, new ProjectedEvent("item.output_text.delta", Map.of("text", "t" + id), false, null, null, null))));
                    return null;
                });
                var retraction = executor.submit(() -> {
                    start.await();
                    proxied.retractContinuationOutput(TENANT, sessionId, turnId, OWNER, "boot", "epoch-original", 0);
                    return null;
                });
                var projection = executor.submit(() -> {
                    start.await();
                    return proxied.materializeNextBatch(TENANT, sessionId, 100);
                });
                start.countDown();
                batch.get(30, TimeUnit.SECONDS);
                retraction.get(30, TimeUnit.SECONDS);
                projection.get(30, TimeUnit.SECONDS);
            }
        }
        assertThat(MySqlLockProbe.innodbDeadlocks(jdbc) - deadlocks).isZero();
        var sequences = store.findEvents(TENANT, sessionId, 0, 1000).stream().map(record -> record.sequence()).toList();
        assertThat(sequences).doesNotHaveDuplicates().isSorted();
        assertThat(sequences.getLast() - sequences.getFirst() + 1).isEqualTo(sequences.size());
    }
}
