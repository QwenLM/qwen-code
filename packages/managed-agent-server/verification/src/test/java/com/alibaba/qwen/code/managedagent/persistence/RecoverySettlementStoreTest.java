package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.time.Duration;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class RecoverySettlementStoreTest extends RecoverySettlementFixture {
    @Test
    void intentSurvivesAStoreRestartWithoutReleasingItsLiveOwner() {
        TurnRecord before = turn();

        mark();
        ManagedAgentStore restarted = newStore();
        TurnRecord saved = restarted.findTurn(TENANT, sessionId, turnId).orElseThrow();

        assertThat(saved.status()).isEqualTo("RUNNING");
        assertThat(saved.errorCode()).isEqualTo(AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
        assertThat(saved.errorMessage()).isEqualTo("hosted_harness_protocol_error: invalid response");
        assertThat(saved.dispatchOwner()).isEqualTo(OWNER);
        assertThat(saved.dispatchLeaseUntil()).isEqualTo(before.dispatchLeaseUntil());
        assertThat(saved.retryCount()).isEqualTo(before.retryCount());
        assertThat(saved.consecutiveFailures()).isEqualTo(before.consecutiveFailures());
    }

    @Test
    void repeatedRechecksPreserveTheFailureBudgetAndOriginalDiagnostic() {
        jdbc.update("UPDATE ma_turn SET retry_count=12, consecutive_failures=9,"
                + " budget_exempt_failures=2 WHERE turn_id=?", turnId);
        mark();
        transactions.executeWithoutResult(status -> {
            assertThat(store.markTurnFailureRecovery(TENANT, sessionId, turnId, OWNER,
                    "a later transient read failed")).isTrue();
            assertThat(store.parkTurnForRuntimeRecovery(TENANT, sessionId, turnId, OWNER,
                    turn().errorMessage(), 60_000)).isTrue();
        });
        TurnRecord parked = turn();
        assertThat(parked.dispatchOwner()).isNull();
        Boolean firstRecheck = transactions.execute(
                status -> store.requestRecoveryRecheck(TENANT, sessionId, turnId));
        assertThat(firstRecheck).isTrue();
        TurnRecord first = turn();
        Boolean secondRecheck = transactions.execute(
                status -> store.requestRecoveryRecheck(TENANT, sessionId, turnId));
        assertThat(secondRecheck).isTrue();
        TurnRecord repeated = turn();

        assertThat(repeated.errorMessage()).isEqualTo(parked.errorMessage());
        assertThat(repeated.retryCount()).isEqualTo(12);
        assertThat(repeated.consecutiveFailures()).isEqualTo(9);
        assertThat(repeated.budgetExemptFailures()).isEqualTo(2);
        assertThat(first.retryAfter()).isLessThanOrEqualTo(store.databaseNow());
        assertThat(repeated.retryAfter()).isEqualTo(first.retryAfter());
        assertThat(repeated.version()).isEqualTo(first.version());
    }

    @Test
    void aTurnBlockedByItsHarnessCanBeRecheckedAndLeavesTheBlockWithItsNextEvent() {
        transactions.executeWithoutResult(status -> assertThat(store.markTurnRecoveryBlocked(TENANT, sessionId,
                turnId, OWNER, AgentStateStore.HARNESS_RECOVERY_BLOCKED, "unknown outcome")).isTrue());
        assertThat(turn().retryAfter()).isGreaterThan(store.databaseNow());

        Boolean recheck = transactions.execute(
                status -> store.requestRecoveryRecheck(TENANT, sessionId, turnId));

        assertThat(recheck).isTrue();
        assertThat(turn().retryAfter()).isLessThanOrEqualTo(store.databaseNow());
        assertThat(turn().errorCode()).isEqualTo(AgentStateStore.HARNESS_RECOVERY_BLOCKED);
        transactions.executeWithoutResult(status -> {
            assertThat(store.claimTurn(TENANT, sessionId, turnId, OWNER, Duration.ofMinutes(1))).isPresent();
            store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original",
                    List.of(new HarnessEvent(2, "boot:epoch-original:2",
                            new ProjectedEvent("item.output_text.delta", Map.of("text", "more"),
                                    false, null, null, null))));
        });
        assertThat(turn().status()).isEqualTo("RUNNING");
        assertThat(turn().errorCode()).isNull();
        assertThat(turn().errorMessage()).isNull();
    }

    @Test
    void aBlockIsAnnouncedAgainOnlyAfterTheTurnWentOnOrForAnotherReason() {
        transactions.executeWithoutResult(status -> store.appendPublicEventIfAbsent(TENANT, sessionId, turnId,
                "item.output_text.delta", Map.of("text", "partial"), false, "boot:epoch-original:1"));
        String harness = AgentStateStore.HARNESS_RECOVERY_BLOCKED;
        block(harness);
        assertThat(blockEvents()).containsExactly(harness);

        for (int recheck = 1; recheck <= 2; recheck++) {
            String from = recheck == 1 ? "epoch-original" : "epoch-1";
            String to = "epoch-" + recheck;
            reclaim();
            transactions.executeWithoutResult(status -> {
                store.retractContinuationOutput(TENANT, sessionId, turnId, OWNER, "boot", from, 0);
                store.recordRecoveryAdmission(TENANT, sessionId, turnId, OWNER, from, from, to, 1);
            });
            assertThat(turn().errorCode()).isNull();
            block(harness);
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE session_id=?"
                + " AND event_type='stream.reconciled'", Integer.class, sessionId)).isEqualTo(1);
        assertThat(blockEvents()).containsExactly(harness);

        reclaim();
        transactions.executeWithoutResult(status -> store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER,
                "epoch-2", List.of(new HarnessEvent(2, "boot:epoch-2:2",
                        new ProjectedEvent("item.output_text.delta", Map.of("text", "more"),
                                false, null, null, null)))));
        block(harness);
        assertThat(blockEvents()).containsExactly(harness, harness);

        reclaim();
        String runtime = AgentStateStore.RUNTIME_RECOVERY_BLOCKED;
        mark();
        assertThat(blockEvents()).as("an intent is not a block yet").containsExactly(harness, harness);
        transactions.executeWithoutResult(status -> assertThat(store.parkTurnForRuntimeRecovery(TENANT, sessionId,
                turnId, OWNER, "unknown outcome", 60_000)).isTrue());
        assertThat(blockEvents()).containsExactly(harness, harness, runtime);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE session_id=?"
                + " AND is_terminal=1", Integer.class, sessionId)).isZero();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void staleOwnersAndExpiredLeasesCannotMarkOrFinish(boolean expired) {
        String owner = expired ? OWNER : "stale-owner";
        if (expired) {
            jdbc.update("UPDATE ma_turn SET dispatch_lease_until=? WHERE turn_id=?", clock.millis() - 1, turnId);
        }

        transactions.executeWithoutResult(status -> {
            assertThat(store.markTurnFailureRecovery(TENANT, sessionId, turnId, owner, "failure"))
                    .isFalse();
            assertThat(store.failRecoveryBlockedTurn(TENANT, sessionId, turnId, owner, "failure"))
                    .isFalse();
            assertThat(store.markTurnRecoveryBlocked(TENANT, sessionId, turnId, owner,
                    AgentStateStore.HARNESS_RECOVERY_BLOCKED, "failure")).isFalse();
            assertThat(store.parkTurnForRuntimeRecovery(TENANT, sessionId, turnId, owner, "failure", 1))
                    .isFalse();
        });
        assertThatThrownBy(() -> transactions.executeWithoutResult(status ->
                store.recordHarnessEvents(TENANT, sessionId, turnId, owner, "epoch-original",
                        List.of(terminal("turn.completed", "COMPLETED")))))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("lease was lost");

        assertThat(turn().status()).isEqualTo("RUNNING");
        assertThat(turn().errorCode()).isNull();
        assertThat(blockEvents()).isEmpty();
        assertNoFailureEvent();
    }

    @Test
    void aUserCancellationCommittedAfterTheIntentCannotBeOverwritten() {
        mark();
        cancel();

        transactions.executeWithoutResult(status -> {
            assertThat(store.markTurnFailureRecovery(TENANT, sessionId, turnId, OWNER, "new failure"))
                    .isFalse();
            assertThat(store.failRecoveryBlockedTurn(TENANT, sessionId, turnId, OWNER, "failure"))
                    .isFalse();
        });

        assertThat(turn().status()).isEqualTo("CANCELLING");
        assertNoFailureEvent();
    }

    @Test
    void nativeTailIsProjectedOnceUnderTheOriginalLease() {
        mark();
        HarnessEvent chunk = new HarnessEvent(2, "boot:epoch-original:2",
                new ProjectedEvent("item.output_text.delta", Map.of("text", "native final output"),
                        false, null, null, null));
        transactions.executeWithoutResult(status -> {
            store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original", List.of(chunk));
            store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original", List.of(chunk));
            store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original",
                    List.of(new HarnessEvent(3, "boot:epoch-original:3",
                            new ProjectedEvent("turn.completed", Map.of(), true, "COMPLETED", null, null))));
        });
        assertThatThrownBy(() -> transactions.executeWithoutResult(status ->
                store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original",
                        List.of(terminal("turn.completed", "COMPLETED")))))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("lease was lost");
        assertThat(turn().status()).isEqualTo("COMPLETED");
        assertThat(turn().dispatchOwner()).isNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE session_id=?"
                + " AND event_type='turn.completed'", Integer.class, sessionId)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE session_id=?"
                + " AND event_type='item.output_text.delta'", Integer.class, sessionId)).isEqualTo(1);
        assertNoFailureEvent();
    }

    private void block(String code) {
        transactions.executeWithoutResult(status -> assertThat(store.markTurnRecoveryBlocked(TENANT, sessionId,
                turnId, OWNER, code, "unknown outcome")).isTrue());
    }

    private void reclaim() {
        transactions.executeWithoutResult(status -> {
            assertThat(store.requestRecoveryRecheck(TENANT, sessionId, turnId)).isTrue();
            assertThat(store.claimTurn(TENANT, sessionId, turnId, OWNER, Duration.ofMinutes(1))).isPresent();
        });
    }

    private List<Object> blockEvents() {
        return store.findEvents(TENANT, sessionId, 0, 100).stream()
                .filter(event -> "turn.recovery_blocked".equals(event.type()))
                .peek(event -> {
                    assertThat(event.turnId()).isEqualTo(turnId);
                    assertThat(event.terminal()).isFalse();
                    assertThat(event.data()).containsOnlyKeys("turnId", "code").containsEntry("turnId", turnId);
                })
                .map(event -> event.data().get("code")).toList();
    }

    protected void mark() {
        transactions.executeWithoutResult(status -> assertThat(store.markTurnFailureRecovery(TENANT,
                sessionId, turnId, OWNER, "hosted_harness_protocol_error: invalid response")).isTrue());
    }

    protected void cancel() {
        transactions.executeWithoutResult(status -> assertThat(store.insertCancelCommand(TENANT,
                "CANCEL_TURN", "cancel-key", "cancel-digest", sessionId, turnId).commandEffect()).isTrue());
    }

    protected void assertNoFailureEvent() {
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE session_id=?"
                + " AND event_type='turn.failed'", Integer.class, sessionId)).isZero();
    }
}
