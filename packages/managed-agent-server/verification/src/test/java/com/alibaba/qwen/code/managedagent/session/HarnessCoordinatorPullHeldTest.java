package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessObservationTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.InOrder;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** A Session held by a work poller is reached only through its poll, so its Turns never open a stream. */
class HarnessCoordinatorPullHeldTest {
    private static final List<Map<String, Object>> INPUT = List.of(Map.of("type", "text", "text", "hello"));
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private final AgentStateStore store = mock(AgentStateStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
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
        when(harness.submit("tenant", "session", "prompt", INPUT, DIGEST)).thenReturn(new Admission(4, "epoch-1"));
        when(harness.pullHolderBoot("tenant", "session")).thenReturn("boot-1");
        coordinator = new HarnessCoordinator(store, harness, new HarnessEventProjector(), mock(RuntimeWarmer.class),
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
        verify(harness, never()).stream(anyString(), anyString(), anyLong(), anyString());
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
        verify(harness, never()).stream(anyString(), anyString(), anyLong(), anyString());
    }

    @Test
    void neverPushesOrStreamsWhenTheHandOffLosesItsLease() {
        admitted();

        dispatch();

        verify(store).recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq("harness:boot-1"), any(Duration.class));
        verify(harness, never()).pushEvents(anyString(), anyString(), anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyLong());
        verify(harness, never()).stream(anyString(), anyString(), anyLong(), anyString());
    }

    @Test
    void lendsARecoveryBlockedTurnToItsHolderInsteadOfObservingAStream() {
        TurnRecord blocked = new TurnRecord("tenant", "session", "turn", "prompt", INPUT, DIGEST, "RUNNING", true,
                "epoch-1", 7L, "previous-owner", Long.MAX_VALUE, 0, 0, 0, null,
                AgentStateStore.HARNESS_RECOVERY_BLOCKED, null, 1, 1, null, 1);
        // #18638: a parked Turn is observed only through the fenced observation
        // sweep, which names the boot that ran it.
        var target = new HarnessObservationTarget("tenant", "session", "turn", "boot-1", "epoch-1", 0);
        when(harness.observationBootIds()).thenReturn(List.of("boot-1"));
        when(store.hasDueHarnessRecoveryParked(anyLong())).thenReturn(true);
        when(store.findHarnessRecoveryParked(anyLong(), eq(List.of("boot-1")), eq(50)))
                .thenReturn(List.of(target));
        when(store.claimHarnessObservation(eq(target), anyString(), any(Duration.class)))
                .thenReturn(Optional.of(blocked));
        when(store.recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq("harness:boot-1"), any(Duration.class))).thenReturn(true);

        coordinator.recoverExpiredTurns();

        verify(harness).pushEvents(eq("tenant"), eq("session"), eq("boot-1"), eq("turn"), eq("prompt"), eq("epoch-1"),
                eq(7L), anyLong());
        verify(harness, never()).observeStream(anyString(), anyString(), any(), anyLong(), anyString());
        verify(store, never()).markTurnRecoveryBlocked(anyString(), anyString(), anyString(), anyString(),
                anyString(), anyString());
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

    private void admitted() {
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed), Optional.of(turn("RUNNING", "epoch-1", 4L, "previous-owner", null)));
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
