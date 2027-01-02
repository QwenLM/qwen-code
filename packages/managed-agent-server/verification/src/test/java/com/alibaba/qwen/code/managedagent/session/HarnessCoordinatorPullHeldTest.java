package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.mockito.InOrder;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** A Session held by a work poller is reached only through its poll, so its Turns never open a stream. */
class HarnessCoordinatorPullHeldTest {
    private static final List<Map<String, Object>> INPUT = List.of(Map.of("type", "text", "text", "hello"));
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private final AgentStateStore store = mock(AgentStateStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final RuntimeWarmer warmer = mock(RuntimeWarmer.class);
    private final TurnRecord claimed = turn("ACCEPTED", null, null, "previous-owner", null);
    private HarnessCoordinator coordinator;

    @BeforeEach
    void setUp() {
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(new SessionRecord("tenant", "session",
                "qwen-code", null, "ACTIVE", null, null, 0, 0, 0, 0, null, 1));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("boot-1")))
                .thenReturn(true);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.createOrLoad("tenant", "session", false)).thenReturn(new Attachment("boot-1", null, null, null));
        when(harness.submit(eq("tenant"), eq("session"), eq("prompt"), eq(INPUT), eq(DIGEST), eq("turn"), any()))
                .thenReturn(new Admission(4, "epoch-1"));
        when(harness.pullHolderBoot("tenant", "session")).thenReturn("boot-1");
        coordinator = new HarnessCoordinator(store, harness, warmer,
                CoordinatorTestSupport.directExecutor(), Clock.systemUTC(), new ManagedAgentProperties());
    }

    @AfterEach
    void tearDown() {
        coordinator.close();
    }

    @Test
    void handsTheTurnToItsHolderAndAsksItToPushInsteadOfStreaming() {
        admitted();
        when(store.recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq("harness:boot-1"), any(Duration.class))).thenReturn(true);

        dispatch();

        // The lease moves first: a pusher that starts before it would be refused and stop.
        InOrder order = inOrder(store, harness);
        order.verify(store).recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(),
                eq("epoch-1"), eq("harness:boot-1"), eq(Duration.ofSeconds(60)));
        order.verify(harness).pushEvents(eq("tenant"), eq("session"), eq("boot-1"), eq("turn"), eq("prompt"),
                eq("epoch-1"), eq(4L), anyLong());
        verify(store, never()).releaseTurnLease(anyString(), anyString(), anyString(), anyString());
    }

    @Test
    void leavesTheTurnToItsHolderLeaseWhenThePushFails() {
        admitted();
        when(store.recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq("harness:boot-1"), any(Duration.class))).thenReturn(true);
        doThrow(new IllegalStateException("unreachable")).when(harness)
                .pushEvents(eq("tenant"), eq("session"), eq("boot-1"), eq("turn"), eq("prompt"), eq("epoch-1"),
                        eq(4L), anyLong());

        dispatch();

        verify(store, never()).releaseTurnLease(anyString(), anyString(), anyString(), anyString());
    }

    @Test
    @ExtendWith(OutputCaptureExtension.class)
    void retriesARunningTurnWhoseHolderRefusesThePush(CapturedOutput output) {
        admitted();
        refusesThePush(true);

        dispatch();

        InOrder order = inOrder(store, harness);
        order.verify(harness).pushEvents(eq("tenant"), eq("session"), eq("boot-1"), eq("turn"), eq("prompt"),
                eq("epoch-1"), eq(4L), anyLong());
        order.verify(store).recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), eq("harness:boot-1"),
                eq("epoch-1"), anyString(), eq(Duration.ofSeconds(60)));
        order.verify(store).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"), anyString(), anyLong(),
                eq(false));
        verify(store, never()).failTurn(anyString(), anyString(), anyString(), anyString(), anyString(),
                anyString());
        assertThat(output).contains("event push failed").contains("status=404 code=hosted_session_not_found");
    }

    @Test
    void leavesARefusedTurnAloneWhenItsLeaseCannotBeTakenBack() {
        admitted();
        refusesThePush(false);

        dispatch();

        verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(), anyString(), anyLong(),
                anyBoolean());
        verify(store, never()).releaseTurnLease(anyString(), anyString(), anyString(), anyString());
    }

    @Test
    void neverPushesOrStreamsWhenTheHandOffLosesItsLease() {
        admitted();

        dispatch();

        verify(store).recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq("harness:boot-1"), any(Duration.class));
        verify(harness, never()).pushEvents(anyString(), anyString(), anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyLong());
    }

    @Test
    void rechecksARecoveryBlockedTurnWithTheTakeoverLoadOfItsHolder() {
        blocked();
        reloads();
        when(store.recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq("harness:boot-1"), any(Duration.class))).thenReturn(true);

        dispatch();

        // A cached attachment would answer the load without asking the Harness.
        InOrder order = inOrder(store, harness);
        order.verify(harness).discardManagedRecovery("tenant", "session");
        order.verify(harness).recoverManagedRuntime("tenant", "session", false);
        order.verify(store).recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(),
                eq("epoch-1"), eq("harness:boot-1"), any(Duration.class));
        order.verify(harness).pushEvents(eq("tenant"), eq("session"), eq("boot-1"), eq("turn"), eq("prompt"),
                eq("epoch-1"), eq(7L), anyLong());
        verify(store, never()).recordRecoveryAdmission(anyString(), anyString(), anyString(), anyString(), any(),
                any(), anyString(), anyLong());
        verify(warmer, never()).warm(anyString());
    }

    @Test
    void retriesARecoveryBlockedTurnWhenItsHolderRefusesThePush() {
        blocked();
        reloads();
        refusesThePush(true);

        dispatch();

        verifyBlockedTurnWaits();
    }

    @Test
    void loadsARecoveryBlockedTurnWhenItsHarnessIsGone() {
        blocked();
        when(harness.recoverManagedRuntime("tenant", "session", false)).thenThrow(new HarnessClaimWait(0));

        dispatch();

        verifyBlockedTurnWaits();
    }

    @Test
    void keepsARecoveryBlockedTurnWhoseLoadIsRefused() {
        blocked();
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenThrow(new HarnessHttpFailure("refused", null, 409, "{}",
                        Map.of("code", "hosted_turn_recovery_required")));

        dispatch();

        verify(harness, never()).pushEvents(anyString(), anyString(), anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyLong());
        verifyBlockedTurnWaits();
    }

    @Test
    void rechecksARecoveryBlockedTurnOnRequest() {
        blocked();
        when(store.requestRecoveryRecheck("tenant", "session", "turn")).thenReturn(true);

        assertThat(coordinator.recheckRecovery("tenant", "session", "turn")).isTrue();

        verify(harness).recoverManagedRuntime("tenant", "session", false);
    }

    @Test
    void deliversTheCancelOfAHeldTurnThroughItsHolderWithoutTakingTheTurn() {
        held();
        when(store.paceHeldCancel("tenant", "session", "turn", Duration.ofSeconds(5))).thenReturn(true);

        coordinator.cancel("tenant", "session", "turn");

        verify(harness).cancelOriginalTurn("tenant", "session", "prompt");
        verify(harness, never()).cancel(anyString(), anyString());
        verify(store, never()).bindHarness(anyString(), anyString(), anyString(), anyString(), anyString());
    }

    @Test
    void sendsNothingWhileAnotherDeliveryHoldsThePace() {
        held();

        coordinator.cancel("tenant", "session", "turn");

        verify(store).paceHeldCancel("tenant", "session", "turn", Duration.ofSeconds(5));
        verify(harness, never()).cancelOriginalTurn(anyString(), anyString(), anyString());
    }

    @Test
    void leavesAHarnessHeldTurnOfAPushedSessionToTheTakeBackLane() {
        held();
        when(harness.pullHolderBoot("tenant", "session")).thenReturn(null);

        coordinator.cancel("tenant", "session", "turn");

        verify(store, never()).paceHeldCancel(anyString(), anyString(), anyString(), any(Duration.class));
        verify(harness, never()).cancelOriginalTurn(anyString(), anyString(), anyString());
        verify(store, never()).bindHarness(anyString(), anyString(), anyString(), anyString(), anyString());
    }

    @Test
    void leavesATurnAnEarlierHolderStillOwnsToItsLease() {
        held();
        when(harness.pullHolderBoot("tenant", "session")).thenReturn("boot-2");

        coordinator.cancel("tenant", "session", "turn");

        verify(store, never()).paceHeldCancel(anyString(), anyString(), anyString(), any(Duration.class));
        verify(harness, never()).cancelOriginalTurn(anyString(), anyString(), anyString());
    }

    @Test
    void sweepsDueCancelsAndPaysARefusedOneWithTheCancellationTakeover() {
        held();
        when(store.findPullHeldCancels(eq(50)))
                .thenReturn(List.of(new DispatchTarget("tenant", "session", "turn")));
        when(store.paceHeldCancel("tenant", "session", "turn", Duration.ofSeconds(5))).thenReturn(true);
        String body = "{\"code\":\"hosted_turn_recovery_required\"}";
        doThrow(new HarnessHttpFailure("refused", null, 409, body, Map.of("code", "hosted_turn_recovery_required")))
                .when(harness).cancelOriginalTurn("tenant", "session", "prompt");
        when(harness.recoverManagedCancellation("tenant", "session"))
                .thenReturn(new Attachment("boot-1", null, 7L, "epoch-1"));

        coordinator.recoverExpiredTurns();

        verify(harness).cancelOriginalTurn("tenant", "session", "prompt");
        verify(harness).recoverManagedCancellation("tenant", "session");
    }

    @ParameterizedTest
    @CsvSource({"turn_blocked, true", "writes_stopped, true", "not_runnable, false"})
    void marksATurnWhoseContinuationMeetsABlock(String reason, boolean marked) {
        // The report came with an earlier load, so the Harness never told of the block.
        var running = Optional.of(turn("RUNNING", "epoch-1", 7L, "previous-owner", null));
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenReturn(running);
        when(store.findTurn("tenant", "session", "turn")).thenReturn(running);
        when(store.requireSession("tenant", "session")).thenReturn(new SessionRecord("tenant", "session",
                "qwen-code", null, "ACTIVE", "boot-1", "epoch-1", 7, 0, 0, 0, null, 1));
        when(store.bindRecoveredHarness(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("boot-1"),
                eq("boot-1"))).thenReturn(true);
        when(store.markTurnRecoveryBlocked(anyString(), anyString(), anyString(), anyString(), anyString(),
                anyString())).thenReturn(true);
        HarnessRuntimeRecovery report = mock(HarnessRuntimeRecovery.class);
        when(report.isContinuationReady()).thenReturn(true);
        when(report.getCheckpointId()).thenReturn("checkpoint-1");
        when(report.getActivationId()).thenReturn("activation-1");
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-1", report, 7L, "epoch-1"));
        when(harness.continueManagedRuntime("tenant", "session", "prompt", "checkpoint-1", "activation-1"))
                .thenThrow(new HarnessHttpFailure("refused", null, 409, "{}",
                        Map.of("code", "hosted_turn_recovery_required", "reason", reason)));

        dispatch();

        verify(store, times(marked ? 1 : 0)).markTurnRecoveryBlocked(eq("tenant"), eq("session"), eq("turn"),
                anyString(), eq(AgentStateStore.HARNESS_RECOVERY_BLOCKED), anyString());
        verify(store, times(marked ? 0 : 1)).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"), anyString(),
                anyLong(), eq(false));
    }

    private void admitted() {
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed), Optional.of(turn("RUNNING", "epoch-1", 4L, "previous-owner", null)));
    }

    private void blocked() {
        var turn = Optional.of(new TurnRecord("tenant", "session", "turn", "prompt", INPUT, DIGEST, "RUNNING", true,
                "epoch-1", 7L, "previous-owner", Long.MAX_VALUE, 0, 0, 0, null,
                AgentStateStore.HARNESS_RECOVERY_BLOCKED, null, 1, 1, null, 1));
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenReturn(turn);
        when(store.findTurn("tenant", "session", "turn")).thenReturn(turn);
        when(store.requireSession("tenant", "session")).thenReturn(new SessionRecord("tenant", "session",
                "qwen-code", null, null, "ACTIVE", "boot-1", "epoch-1", 7, 0, 0, 0, 0, null, 1,
                new ContextBinding("tenant", "workspace", 1, "storage", ".", "config", 1),
                "yolo", "hosted-workspace-files/1"));
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(warmer.isEnabled()).thenReturn(true);
    }

    private void reloads() {
        when(harness.recoverManagedRuntime("tenant", "session", false))
                .thenReturn(new Attachment("boot-1", null, 7L, "epoch-1"));
    }

    // A failed recheck proves nothing about the Turn, so it spends no budget.
    private void verifyBlockedTurnWaits() {
        verify(store).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"), anyString(), anyLong(), eq(true));
        verify(store, never()).failTurn(anyString(), anyString(), anyString(), anyString(), anyString(),
                anyString());
    }

    private void refusesThePush(boolean leaseReturns) {
        when(store.recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq("harness:boot-1"), any(Duration.class))).thenReturn(true);
        when(store.recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), eq("harness:boot-1"),
                eq("epoch-1"), anyString(), any(Duration.class))).thenReturn(leaseReturns);
        String body = "{\"code\":\"hosted_session_not_found\"}";
        doThrow(new HarnessHttpFailure("refused", null, 404, body, Map.of("code", "hosted_session_not_found")))
                .when(harness).pushEvents(anyString(), anyString(), anyString(), anyString(), anyString(),
                        anyString(), anyLong(), anyLong());
    }

    private void held() {
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenReturn(Optional.empty());
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(turn("CANCELLING", "epoch-1", 7L, "harness:boot-1", null)));
    }

    private void dispatch() {
        coordinator.dispatch("tenant", "session", "turn");
    }

    private static TurnRecord turn(String status, String eventEpoch, Long lastEventId, String owner,
            String errorCode) {
        return new TurnRecord("tenant", "session", "turn", "prompt", INPUT, DIGEST, status, false, eventEpoch,
                lastEventId, owner, Long.MAX_VALUE, 0, 0, 0, null, errorCode, null, 1, 1, null, 1);
    }
}
