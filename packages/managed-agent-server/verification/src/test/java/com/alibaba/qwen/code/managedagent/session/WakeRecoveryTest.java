package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWakeRecoveryStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.PendingPage;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.util.List;
import java.util.Optional;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.mockito.Mockito.*;

class WakeRecoveryTest {
    private static final long RETRY_MS = 30_000L;
    private final JdbcWakeRecoveryStore store = mock(JdbcWakeRecoveryStore.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final JdbcChildResultRelayStore records = mock(JdbcChildResultRelayStore.class);
    private final ManagedAgentProperties properties = new ManagedAgentProperties();

    private WakeRecovery recovery() {
        properties.getSessionStore().setWorkspaceId("workspace");
        return new WakeRecovery(store, harness, records, properties);
    }

    private void stubPending(Candidate... rows) {
        when(store.suspectBoots()).thenReturn(List.of());
        when(store.findPendingPage("workspace", 16, Set.of(), Set.of(), null, List.of()))
                .thenReturn(new PendingPage(List.of(rows), null));
    }

    @Test
    void aFailedLoadLeavesDurableRetryAndDoesNotStarveAnotherSession() {
        var first = new Candidate("tenant", "workspace", "first", 1, 2, 0, null, null, false);
        var second = new Candidate("tenant", "workspace", "second", 1, 2, 0, null, null, false);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(first, second);
        for (var row : List.of(first, second)) {
            when(store.claim(row, RETRY_MS)).thenReturn(true);
            when(store.hasPendingInput(row)).thenReturn(Optional.of(true));
            when(store.recordPending(row, true)).thenReturn(true);
        }
        doThrow(new IllegalStateException("unavailable")).when(harness).recoverForWake("tenant", "first");
        recovery().scan();
        verify(harness).recoverForWake("tenant", "second");
        verify(store, never()).recordPending(first, false);
    }

    @Test
    void aPartialProofNeitherStampsNorLoadsAndLetsTheNextCandidateRecover() {
        var first = new Candidate("tenant", "workspace", "first", 1000, 1000, 0, null, null, false);
        var second = new Candidate("tenant", "workspace", "second", 1, 1, 0, null, null, false);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(first, second);
        when(store.claim(first, RETRY_MS)).thenReturn(true);
        when(store.claim(second, RETRY_MS)).thenReturn(true);
        when(store.hasPendingInput(first)).thenReturn(Optional.empty());
        when(store.hasPendingInput(second)).thenReturn(Optional.of(true));
        when(store.recordPending(second, true)).thenReturn(true);
        recovery().scan();
        verify(store, never()).recordPending(eq(first), anyBoolean());
        verify(store, never()).deferUntil(eq(first), anyLong());
        verify(harness, never()).recoverForWake("tenant", "first");
        verify(harness).recoverForWake("tenant", "second");
    }

    @Test
    void aProvenDeferredLoopHeadDefersRetryUntilItsDueTime() {
        var deferred = new Candidate("tenant", "workspace", "loop-session", 3, 5, 0, null, null, false);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(deferred);
        when(store.claim(deferred, RETRY_MS)).thenReturn(true);
        when(store.hasPendingInput(deferred)).thenReturn(Optional.empty());
        when(store.deferredUntil(deferred)).thenReturn(9_999_000L);
        recovery().scan();
        verify(store).deferUntil(deferred, 9_999_000L);
        verify(store, never()).recordPending(eq(deferred), anyBoolean());
        verify(harness, never()).recoverForWake(anyString(), anyString());
    }

    @Test
    void aStoppedChildDoesNotRestartItsPendingMessages() {
        var child = new Candidate("tenant", "workspace", "child", 1, 2, 0, "parent", "run", false);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(child);
        when(store.claim(child, RETRY_MS)).thenReturn(true);
        when(store.hasPendingInput(child)).thenReturn(Optional.of(true));
        when(store.recordPending(child, true)).thenReturn(true);
        when(records.childRunBody("tenant", "parent", "run"))
                .thenReturn(JsonNodeFactory.instance.objectNode().put("stopRequested", true));
        recovery().scan();
        verify(store).recordPending(child, true);
        verify(store).recordPending(child, false);
        verify(records).childRunBody("tenant", "parent", "run");
        verify(harness, never()).recoverForWake(anyString(), anyString());
    }

    @ParameterizedTest
    @ValueSource(strings = {"settled", "failed", "cancelled", "running"})
    void onlyAnActiveChildRunCanRecover(String state) {
        var child = new Candidate("tenant", "workspace", "child", 1, 2, 0, "parent", "run", false);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(child);
        when(store.claim(child, RETRY_MS)).thenReturn(true);
        when(store.hasPendingInput(child)).thenReturn(Optional.of(true));
        when(store.recordPending(child, true)).thenReturn(true);
        var body = JsonNodeFactory.instance.objectNode().put("stopRequested", false);
        body.putObject("run").put("state", state);
        when(records.childRunBody("tenant", "parent", "run")).thenReturn(body);
        recovery().scan();
        verify(records).childRunBody("tenant", "parent", "run");
        if ("running".equals(state)) {
            verify(harness).recoverForWake("tenant", "child");
            verify(store, never()).recordPending(child, false);
        } else {
            verify(harness, never()).recoverForWake(anyString(), anyString());
            verify(store).recordPending(child, false);
        }
    }

    @Test
    void theWakeSpanIsARootLinkedToTheSessionsLatestTracedTurn() {
        var row = new Candidate("tenant", "workspace", "session", 40, 80, 0, null, null, true);
        var parked = TraceContext.parse("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", null);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(row);
        when(store.claim(row, RETRY_MS)).thenReturn(true);
        when(store.latestTurnTraceContext(row)).thenReturn(parked);
        var spans = new SpanRecorder();
        var recovery = recovery();
        recovery.configureTracer(spans.tracer);
        recovery.scan();
        var wake = spans.spans("managed_agent.turn.wake");
        assertEquals(1, wake.size());
        assertEquals(List.of(parked.spanId()), SpanRecorder.links(wake.getFirst()));
        assertNotEquals(parked.traceId(), wake.getFirst().getTraceId());
        verify(harness).recoverForWake("tenant", "session");
    }

    @Test
    void aFailedTraceLookupStillWakesTheSessionWithoutALink() {
        var row = new Candidate("tenant", "workspace", "session", 40, 80, 0, null, null, true);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(row);
        when(store.claim(row, RETRY_MS)).thenReturn(true);
        when(store.latestTurnTraceContext(row)).thenThrow(new IllegalStateException("connection lost"));
        var spans = new SpanRecorder();
        var recovery = recovery();
        recovery.configureTracer(spans.tracer);
        recovery.scan();
        var wake = spans.spans("managed_agent.turn.wake");
        assertEquals(1, wake.size());
        assertEquals(List.of(), SpanRecorder.links(wake.getFirst()));
        verify(harness).recoverForWake("tenant", "session");
    }

    @Test
    void aStampedHeadLoadsWithoutReplayingItsJournal() {
        var row = new Candidate("tenant", "workspace", "session", 40, 80, 0, null, null, true);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(row);
        when(store.claim(row, RETRY_MS)).thenReturn(true);
        recovery().scan();
        verify(store, never()).hasPendingInput(any());
        verify(store, never()).recordPending(any(), anyBoolean());
        verify(harness).recoverForWake("tenant", "session");
    }

    @Test
    void aStampedChildOfAStoppedRunIsClearedWithoutLoading() {
        var child = new Candidate("tenant", "workspace", "child", 1, 2, 0, "parent", "run", true);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(child);
        when(store.claim(child, RETRY_MS)).thenReturn(true);
        when(records.childRunBody("tenant", "parent", "run"))
                .thenReturn(JsonNodeFactory.instance.objectNode().put("stopRequested", true));
        recovery().scan();
        verify(store, never()).hasPendingInput(any());
        verify(store).recordPending(child, false);
        verify(harness, never()).recoverForWake(anyString(), anyString());
    }

    @Test
    void aSettledPrefixClearsTheHintWithoutLoading() {
        var row = new Candidate("tenant", "workspace", "session", 1, 2, 0, null, null, false);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(row);
        when(store.claim(row, RETRY_MS)).thenReturn(true);
        when(store.hasPendingInput(row)).thenReturn(Optional.of(false));
        when(store.recordPending(row, false)).thenReturn(true);
        recovery().scan();
        verify(store).recordPending(row, false);
        verify(harness, never()).recoverForWake(anyString(), anyString());
        verifyNoInteractions(records);
    }

    @Test
    void aRefusedProofStampNeverReadsTheParentOrLoadsWork() {
        var row = new Candidate("tenant", "workspace", "child", 1, 2, 0, "parent", "run", false);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(row);
        when(store.claim(row, RETRY_MS)).thenReturn(true);
        when(store.hasPendingInput(row)).thenReturn(Optional.of(true));
        when(store.recordPending(row, true)).thenReturn(false);
        recovery().scan();
        verify(store).recordPending(row, true);
        verify(harness, never()).recoverForWake(anyString(), anyString());
        verifyNoInteractions(records);
    }

    @Test
    void unavailableHarnessAndLostClaimNeverReadOrLoadWork() {
        recovery().scan();
        verifyNoInteractions(store);
        when(harness.isAvailable()).thenReturn(true);
        var row = new Candidate("tenant", "workspace", "session", 1, 2, 0, null, null, false);
        stubPending(row);
        recovery().scan();
        verify(store, never()).hasPendingInput(row);
        verify(harness, never()).recoverForWake(anyString(), anyString());
    }

    @Test
    void recordsWakeRecoveryMetricsForSucceededAndDeferredAttempts() {
        var first = new Candidate("tenant", "workspace", "first", 1, 2, 0, null, null, true);
        var second = new Candidate("tenant", "workspace", "second", 1, 2, 0, null, null, true);
        when(harness.isAvailable()).thenReturn(true);
        stubPending(first, second);
        when(store.claim(first, RETRY_MS)).thenReturn(true);
        when(store.claim(second, RETRY_MS)).thenReturn(true);
        doThrow(new IllegalStateException("unavailable")).when(harness).recoverForWake("tenant", "first");

        var recorded = new java.util.ArrayList<String>();
        WakeRecovery wake = recovery();
        wake.configureMetrics(new ManagedMetrics() {
            @Override
            public void recordRecovery(String kind, String outcome) {
                recorded.add(kind + ":" + outcome);
            }
        });
        wake.scan();
        assertEquals(List.of("wake:deferred", "wake:ok"), recorded);
    }
}
