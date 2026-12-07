package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class HarnessCoordinatorEventIngestTest {
    private static final List<Map<String, Object>> INPUT = List.of(Map.of("type", "text", "text", "hello"));
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private final AgentStateStore store = mock(AgentStateStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final TurnRecord claimed = turn("ACCEPTED", null, null);

    @BeforeEach
    void setUp() {
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenReturn(Optional.of(claimed));
        when(store.requireSession("tenant", "session")).thenReturn(new SessionRecord("tenant", "session",
                "qwen-code", null, "ACTIVE", null, null, 0, 0, 0, 0, null, 1));
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("boot-1")))
                .thenReturn(true);
        when(store.findTurn("tenant", "session", "turn")).thenReturn(Optional.of(claimed));
        when(harness.createOrLoad("tenant", "session", false)).thenReturn(new Attachment("boot-1", null, null, null));
    }

    @Test
    void handsAFreshSubmissionToTheHarnessWithoutOpeningAStream() {
        when(harness.supportsEventIngest()).thenReturn(true);
        when(ingestSubmit()).thenReturn(new Admission(4, "epoch-1"));
        when(store.recordAdmissionHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq(4L), eq("harness:boot-1"), any(Duration.class))).thenReturn(true);

        dispatch();

        verify(store).recordAdmissionHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq(4L), eq("harness:boot-1"), eq(Duration.ofSeconds(60)));
        verify(store, never()).recordAdmission(anyString(), anyString(), anyString(), anyString(), anyString(),
                anyLong());
        verify(store, never()).releaseTurnLease(anyString(), anyString(), anyString(), anyString());
        verify(harness, never()).stream(anyString(), anyString(), anyLong(), anyString());
    }

    @Test
    void cancelsAndHandsOffATurnCancelledBeforeAdmissionThroughThePullHolder() {
        when(harness.supportsEventIngest()).thenReturn(true);
        when(harness.pullHolderBoot("tenant", "session")).thenReturn("boot-1");
        when(ingestSubmit()).thenReturn(new Admission(4, "epoch-1"));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed), Optional.of(turn("CANCELLING", "epoch-1", 4L)));
        when(store.recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq("harness:boot-1"), any(Duration.class))).thenReturn(true);

        dispatch();

        verify(store).recordAdmissionHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq(4L), eq("harness:boot-1"), any(Duration.class));
        verify(harness).cancel("tenant", "session");
        verify(store).recordStreamHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"),
                eq("harness:boot-1"), eq(Duration.ofSeconds(60)));
        verify(harness).pushEvents(eq("tenant"), eq("session"), eq("boot-1"), eq("turn"), eq("prompt"), eq("epoch-1"),
                eq(4L), anyLong());
        verify(harness, never()).stream(anyString(), anyString(), anyLong(), anyString());
    }

    @Test
    void neverFallsBackToStreamWhenIngestIsSupportedWithoutAPullHolder() {
        when(harness.supportsEventIngest()).thenReturn(true);
        when(harness.pullHolderBoot("tenant", "session")).thenReturn(null);
        when(ingestSubmit()).thenReturn(new Admission(4, "epoch-1"));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed), Optional.of(turn("CANCELLING", "epoch-1", 4L)));

        dispatch();

        verify(harness).cancel("tenant", "session");
        verify(harness, never()).stream(anyString(), anyString(), anyLong(), anyString());
    }

    @Test
    void streamsOnlyWhenIngestIsUnsupported() {
        when(harness.supportsEventIngest()).thenReturn(false);
        when(harness.submit("tenant", "session", "prompt", INPUT, DIGEST)).thenReturn(new Admission(4, "epoch-1"));
        when(store.findTurn("tenant", "session", "turn"))
                .thenReturn(Optional.of(claimed), Optional.of(turn("RUNNING", "epoch-1", 4L)));
        when(harness.stream("tenant", "session", 4, "epoch-1")).thenThrow(new IllegalStateException("stop"));

        dispatch();

        verify(store).recordAdmission(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("epoch-1"), eq(4L));
        verify(store, never()).recordAdmissionHandOff(anyString(), anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyString(), any(Duration.class));
        verify(harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString(), anyString(),
                any(BooleanSupplier.class));
        verify(harness).stream("tenant", "session", 4, "epoch-1");
    }

    @Test
    void keepsTheSubmissionLeasedOnlyWhileTheTurnLeaseHolds() {
        var properties = new ManagedAgentProperties();
        properties.getDispatch().setLeaseRenewInterval(Duration.ofMillis(10));
        AtomicBoolean renews = new AtomicBoolean(true);
        when(store.renewTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                .thenAnswer(invocation -> renews.get());
        when(harness.supportsEventIngest()).thenReturn(true);
        List<Boolean> leased = new CopyOnWriteArrayList<>();
        when(ingestSubmit()).thenAnswer(invocation -> {
            BooleanSupplier lease = invocation.getArgument(6);
            leased.add(lease.getAsBoolean());
            renews.set(false);
            long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (lease.getAsBoolean() && System.nanoTime() < until) {
                Thread.sleep(5);
            }
            leased.add(lease.getAsBoolean());
            return new Admission(4, "epoch-1");
        });

        dispatch(properties);

        assertThat(leased).containsExactly(true, false);
        verify(store, never()).recordAdmissionHandOff(anyString(), anyString(), anyString(), anyString(),
                anyString(), anyLong(), anyString(), any(Duration.class));
    }

    private Admission ingestSubmit() {
        return harness.submit(eq("tenant"), eq("session"), eq("prompt"), eq(INPUT), eq(DIGEST), eq("turn"),
                any(BooleanSupplier.class));
    }

    private void dispatch() {
        dispatch(new ManagedAgentProperties());
    }

    private void dispatch(ManagedAgentProperties properties) {
        HarnessCoordinator coordinator = new HarnessCoordinator(store, harness, new HarnessEventProjector(),
                mock(RuntimeWarmer.class), CoordinatorTestSupport.directExecutor(), Clock.systemUTC(),
                properties);
        try {
            coordinator.dispatch("tenant", "session", "turn");
        } finally {
            coordinator.close();
        }
    }

    private static TurnRecord turn(String status, String eventEpoch, Long lastEventId) {
        return new TurnRecord("tenant", "session", "turn", "prompt", INPUT, DIGEST, status, false, eventEpoch,
                lastEventId, "previous-owner", Long.MAX_VALUE, 0, 0, 0, null, null, null, 1, 1, null, 1);
    }
}
