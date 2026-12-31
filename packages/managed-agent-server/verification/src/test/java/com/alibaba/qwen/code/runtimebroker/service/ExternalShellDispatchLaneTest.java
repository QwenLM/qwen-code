package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.StoreFailureException;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * The external foreground-Shell lane (#15512 slice C), whose worker publishes
 * nothing to the control plane: the Broker opens its channel, moves the bytes
 * itself and only then settles.
 *
 * <p>Every other v3 placement has its worker finish its own publication before
 * it settles, so only the durable envelope may answer there. These cases pin the
 * difference, because reading the worker's settled answer as "not yet durable"
 * leaves an ordinary successful call polling until its window expires.
 */
class ExternalShellDispatchLaneTest {
    @Test
    @Timeout(15)
    void successfulShellMovesItsCaptureAndSettlesThePublishedEnvelope() {
        var fixture = new Fixture();
        fixture.dispatch();

        assertEquals(List.of("begin", "execute", "drain", "published"), fixture.events);
        // The worker's envelope names its own local manifest; the settled record
        // must carry the control plane's rebuilt one, which is what the Harness
        // compares against `/finished` verbatim.
        assertNotNull(fixture.settled.get());
        assertEquals(fixture.publishedEnvelope(), fixture.settled.get());
        assertEquals("control-plane-manifest",
                capture(fixture.settled.get()).get("manifest"));
        assertNull(fixture.unknown.get(), "A drained call must not be marked unknown");
    }

    @Test
    @Timeout(15)
    void sharedExternalExtensionShellMovesItsCaptureAndSettlesThePublishedEnvelope() {
        var fixture = Fixture.forSharedExtensionWorkspace();
        fixture.dispatch();

        assertEquals(List.of("begin", "execute", "drain", "published"), fixture.events);
        assertNotNull(fixture.settled.get());
        assertEquals(fixture.publishedEnvelope(), fixture.settled.get());
        assertEquals("control-plane-manifest",
                capture(fixture.settled.get()).get("manifest"));
        assertNull(fixture.unknown.get(), "A drained extension Shell call must not be marked unknown");
    }

    @Test
    @Timeout(15)
    void shellOutlivingItsExecuteTimeoutArrivesThroughTheResultPoll() {
        var fixture = new Fixture();
        // The execute call answers before the process ends, exactly as a
        // foreground command longer than the transport's own request timeout
        // does; the status poll is then the only way its outcome arrives.
        fixture.answer.complete(Map.of("state", "executing"));
        fixture.statusAnswers.add(CompletableFuture.completedFuture(Map.of(
                "state", "settled", "result", fixture.workerEnvelope())));
        fixture.dispatch();

        assertEquals(List.of("begin", "execute", "status", "drain", "published"), fixture.events);
        assertEquals(fixture.publishedEnvelope(), fixture.settled.get());
    }

    @Test
    @Timeout(15)
    void startedShellWithAnIncompleteCaptureRefusesInsteadOfSettling() {
        var fixture = new Fixture();
        var partial = Map.<String, Object>of(
                "executionStatus", "success",
                "responseParts", List.of(),
                "capture", Map.of("captureStatus", "partial", "manifest", "worker-manifest"));
        fixture.answer.complete(Map.of("state", "settled", "result", partial));
        fixture.dispatch();

        // `finish` admits only a complete capture, so no retry could publish
        // these bytes. Settling would let the close reach a stop the worker can
        // never prove, so the record stays recoverable instead.
        assertNull(fixture.settled.get());
        assertEquals("execution", fixture.unknown.get());
        assertTrue(fixture.events.stream().noneMatch("drain"::equals));
    }

    @Test
    @Timeout(15)
    void unstartedShellSettlesWithoutMovingAnyBytes() {
        var fixture = new Fixture();
        var unstarted = new java.util.LinkedHashMap<String, Object>();
        unstarted.put("executionStatus", "not_started");
        unstarted.put("responseParts", List.of());
        unstarted.put("capture", null);
        fixture.answer.complete(Map.of("state", "settled", "result", unstarted));
        fixture.dispatch();

        assertEquals("not_started", fixture.settled.get().get("executionStatus"));
        assertTrue(fixture.events.stream().noneMatch("drain"::equals));
        assertTrue(fixture.events.stream().noneMatch("published"::equals));
    }

    @Test
    @Timeout(15)
    void recoveredDispatchSettlesFromAnAlreadyFinishedPublicationWithoutMovingAgain() {
        var fixture = new Fixture();
        // The drain finished but its settle did not land. Publishing over a
        // FINISHED lane would refuse, so the durable envelope is already the
        // outcome.
        fixture.finished = true;
        fixture.dispatch();

        assertEquals(fixture.publishedEnvelope(), fixture.settled.get());
        assertTrue(fixture.events.stream().noneMatch("drain"::equals));
    }

    @Test
    @Timeout(15)
    void revocationDoesNotWaitForResultPollingPausedInPublicationVerifier() throws Exception {
        var fixture = new Fixture();
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var evidence = new DeploymentEvidence(target, Clock.fixed(Instant.EPOCH, ZoneOffset.UTC));
        evidence.replace(1, new DeploymentEvidence.Snapshot(target, Instant.MAX, Instant.MAX));
        when(fixture.registry.deploymentEvidence()).thenReturn(evidence);
        fixture.finished = true;
        var queryEntered = new CountDownLatch(1);
        var releaseQuery = new CountDownLatch(1);
        fixture.onFinished = () -> {
            queryEntered.countDown();
            try {
                releaseQuery.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        };
        fixture.answer.complete(Map.of("state", "executing"));
        var failure = new AtomicReference<Throwable>();
        var dispatched = new Thread(() -> {
            try {
                fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD, fixture.grant);
            } catch (Throwable throwable) {
                failure.set(throwable);
            }
        });
        Thread revoker = null;
        try {
            dispatched.start();
            assertTrue(queryEntered.await(2, TimeUnit.SECONDS));
            var revokeFailure = new AtomicReference<Throwable>();
            revoker = new Thread(() -> {
                try {
                    evidence.replace(2, null);
                } catch (Throwable throwable) {
                    revokeFailure.set(throwable);
                }
            });
            revoker.start();
            revoker.join(1_000);
            assertFalse(revoker.isAlive(), "Revocation must not wait for the result query");
            assertNull(revokeFailure.get());
            releaseQuery.countDown();
            dispatched.join(2_000);
            assertFalse(dispatched.isAlive());
            assertNull(failure.get());
            fixture.awaitOutcome();
            assertEquals(fixture.publishedEnvelope(), fixture.settled.get());
            assertNull(fixture.unknown.get());
        } finally {
            releaseQuery.countDown();
            dispatched.join(2_000);
            if (revoker != null) {
                revoker.join(2_000);
            }
        }
    }

    @Test
    @Timeout(15)
    void failedDrainLeavesTheCallUnknownAndTheChannelUnacknowledged() {
        var fixture = new Fixture();
        fixture.failDrain = true;
        fixture.dispatch();

        assertNull(fixture.settled.get());
        assertEquals("execution", fixture.unknown.get());
        assertTrue(fixture.events.stream().noneMatch("published"::equals));
    }

    @Test
    @Timeout(15)
    void refusedChannelBeginNeverStartsTheShellAndLeavesTheCallUnknown() {
        var fixture = new Fixture();
        fixture.failBegin = true;
        fixture.dispatch();

        // The worker prepares against a channel that already exists, so a
        // refused begin must stop the Shell rather than run a command whose
        // output has nowhere to go.
        assertNull(fixture.settled.get());
        assertEquals("execution", fixture.unknown.get());
        assertEquals(List.of("begin"), fixture.events);
    }

    @Test
    @Timeout(15)
    void retryableChannelBeginFailureLeavesCallUnknownWithoutPolling() {
        var fixture = new Fixture();
        fixture.retryableBeginFailure = true;
        fixture.answer.complete(Map.of("state", "executing"));
        fixture.statusAnswers.add(CompletableFuture.completedFuture(
                Map.of("state", "settled", "result", fixture.workerEnvelope())));
        fixture.dispatch();

        assertNull(fixture.settled.get());
        assertEquals("execution", fixture.unknown.get());
        assertEquals(List.of("begin"), fixture.events);
        verify(fixture.transport, never()).statusV3(any(), any(), any(), anyLong());
    }

    @Test
    @Timeout(15)
    void asyncChannelMeasuresRpcElapsedFromTransportStart() {
        var fixture = new Fixture();
        fixture.channel = new CompletableFuture<>();
        fixture.answer.complete(Map.of("state", "executing"));
        fixture.statusAnswers.add(CompletableFuture.completedFuture(
                Map.of("state", "settled", "result", fixture.workerEnvelope())));
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD, fixture.grant);
        fixture.channel.complete("channel");
        fixture.awaitOutcome();

        assertEquals(fixture.publishedEnvelope(), fixture.settled.get());
        verify(fixture.executions, org.mockito.Mockito.timeout(2_000)).mergePhaseTimings(
                eq("execution"), argThat(timings -> timings.brokerDispatchMs() != null
                        && timings.brokerDispatchMs() < 10_000L));
    }

    @ParameterizedTest
    @ValueSource(strings = {"closed", "cancelled", "fenced", "other-owner", "transient", "store"})
    @Timeout(15)
    void pendingChannelRechecksBeforeStartingTheShell(String reason) {
        var fixture = new Fixture();
        fixture.channel = new CompletableFuture<>();
        fixture.answer.complete(Map.of("state", "executing"));
        fixture.statusAnswers.add(CompletableFuture.completedFuture(
                Map.of("state", "settled", "result", fixture.workerEnvelope())));
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD, fixture.grant);
        if ("closed".equals(reason)) {
            fixture.closed.set(true);
            fixture.dispatcher.releaseExternalShells();
        } else if ("cancelled".equals(reason)) {
            var cancelled = mock(ToolExecutionRecord.class);
            when(cancelled.getState()).thenReturn(ToolExecutionRecord.State.CANCEL_REQUESTED);
            when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE)).thenReturn(cancelled);
        } else if ("transient".equals(reason)) {
            when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE))
                    .thenThrow(new RuntimeBrokerException(503, "runtime_store_unavailable",
                            "Store unavailable", true));
        } else if ("store".equals(reason)) {
            when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE))
                    .thenThrow(new StoreFailureException("Store unavailable", new IllegalStateException("down")));
        } else {
            when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE)).thenReturn(null);
            var fenced = mock(ToolExecutionRecord.class);
            when(fenced.getState()).thenReturn("other-owner".equals(reason)
                    ? ToolExecutionRecord.State.EXECUTING
                    : ToolExecutionRecord.State.UNKNOWN);
            when(fenced.getDispatchOwner()).thenReturn("other-owner".equals(reason)
                    ? "other-broker"
                    : "broker");
            when(fenced.getDispatchGeneration()).thenReturn(7L);
            when(fixture.executions.findByExecutionCallId("execution")).thenReturn(fenced);
        }
        boolean preserved = "fenced".equals(reason) || "other-owner".equals(reason);
        boolean undecided = "transient".equals(reason) || "store".equals(reason);
        if (preserved) {
            when(fixture.state.settleExecution(any(), any())).thenReturn(false);
        }
        fixture.channel.complete("channel");
        if (preserved) {
            assertEquals(List.of("begin"), fixture.events);
            verify(fixture.state, org.mockito.Mockito.timeout(2_000))
                    .settleExecution(eq(fixture.executing), any());
            verify(fixture.state, never()).markUnknown(any());
        } else if (undecided) {
            assertEquals(List.of("begin"), fixture.events);
            verify(fixture.state, never()).settleExecution(any(), any());
            verify(fixture.state, never()).markUnknown(any());
        } else {
            verify(fixture.state, org.mockito.Mockito.timeout(2_000)).settleExecution(
                    eq(fixture.executing), argThat(result -> "not_started".equals(result.get("executionStatus"))));
            verify(fixture.executions, org.mockito.Mockito.times("closed".equals(reason) ? 1 : 2))
                    .claimDispatch("execution", "broker", Fixture.LEASE);
            assertNull(fixture.unknown.get());
            assertEquals(List.of("begin", "discard"), fixture.events);
        }
        verify(fixture.registry, never()).workerFailed(any());
        verify(fixture.transport, never()).executeV3(any(), any(), any(), any(), any());
    }

    @Test
    void settleClosedPreparedSettlesUnstartedBackgroundSibling() {
        var records = mock(ToolExecutionRepository.class);
        var state = mock(RuntimeExecutionState.class);
        var latest = mock(ToolExecutionRecord.class);
        when(latest.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(records.findByExecutionCallId("execution")).thenReturn(latest);
        var settled = mock(ToolExecutionRecord.class);
        var settledResult = Map.<String, Object>of("executionStatus", "not_started");
        when(settled.getResult()).thenReturn(settledResult);
        when(records.settlePrepared(eq(latest), any(), any())).thenReturn(settled);
        var result = RuntimeBrokerSupport.settleClosedPrepared(records,
                Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                state, "execution");
        assertSame(settled, result);
        verify(state).settleUnstartedBackgroundSiblings("execution", settledResult);
    }

    @Test
    void discardUnusedChannelReturnsSettledRecordOnSynchronousDiscardThrow() {
        var shell = mock(ExternalShellPublication.class);
        var context = mock(SessionContext.class);
        when(context.lease()).thenReturn(mock(RuntimeLease.class));
        when(context.binding()).thenReturn(mock(RuntimeBindingRecord.class));
        var record = mock(ToolExecutionRecord.class);
        var current = mock(ToolExecutionRecord.class);
        when(current.getState()).thenReturn(ToolExecutionRecord.State.SETTLED);
        when(current.getDispatchOwner()).thenReturn(null);
        when(current.isTerminal()).thenReturn(true);
        when(current.isCancelRequested()).thenReturn(true);
        var grant = mock(RuntimePublicationGrant.class);
        when(shell.discard(any(), any(), any(), any()))
                .thenThrow(new IllegalStateException("discard failed"));
        var result = RuntimeBrokerSupport.discardUnusedChannel(
                shell, context, record, current, grant, "channel")
                .toCompletableFuture().join();
        assertSame(current, result);
        verify(shell).discard(any(), any(), eq(record), eq(grant));
    }

    @Test
    void discardUnusedChannelKeepsUnknownAndOwnedCancellations() {
        var shell = mock(ExternalShellPublication.class);
        var context = mock(SessionContext.class);
        var record = mock(ToolExecutionRecord.class);
        var grant = mock(RuntimePublicationGrant.class);
        for (var variant : List.of(
                new Object[] {ToolExecutionRecord.State.UNKNOWN, null},
                new Object[] {ToolExecutionRecord.State.UNKNOWN, "broker"},
                new Object[] {ToolExecutionRecord.State.CANCEL_REQUESTED, "broker"})) {
            var current = mock(ToolExecutionRecord.class);
            when(current.getState()).thenReturn((ToolExecutionRecord.State) variant[0]);
            when(current.getDispatchOwner()).thenReturn((String) variant[1]);
            when(current.isCancelRequested()).thenReturn(true);
            when(current.isTerminal()).thenReturn(false);
            var result = RuntimeBrokerSupport.discardUnusedChannel(
                    shell, context, record, current, grant, "channel")
                    .toCompletableFuture().join();
            assertSame(current, result);
        }
        verifyNoInteractions(shell);
    }

    @Test
    void terminalOwnerlessChannelIsDiscardedWithoutAGrant() {
        var fixture = Fixture.forSharedExtensionWorkspace();
        var current = mock(ToolExecutionRecord.class);
        when(current.getState()).thenReturn(ToolExecutionRecord.State.SETTLED);
        when(current.getDispatchOwner()).thenReturn(null);
        when(current.isTerminal()).thenReturn(true);
        when(fixture.executions.findByExecutionCallId("execution")).thenReturn(current);
        RuntimeExecutionExternalShell.discardUnused(fixture.verifier(), fixture.executions,
                fixture.context, fixture.prepared, null).toCompletableFuture().join();
        assertEquals(List.of("discard"), fixture.events);
    }

    @Test
    void cancelledDispatchBeforeStartDiscardsTheOpenedChannel() {
        var fixture = new Fixture();
        var cancelled = fixture.prepared;
        when(cancelled.isCancelRequested()).thenReturn(true);
        var terminal = mock(ToolExecutionRecord.class);
        when(terminal.isTerminal()).thenReturn(true);
        when(terminal.getDispatchOwner()).thenReturn("broker");
        when(terminal.getDispatchGeneration()).thenReturn(7L);
        when(terminal.getExecutionCallId()).thenReturn("execution");
        when(terminal.getReference()).thenReturn(Fixture.REFERENCE);
        var cancelledResult = Map.<String, Object>of("executionStatus", "not_started");
        when(terminal.getResult()).thenReturn(cancelledResult);
        when(cancelled.withResult(any(), anyLong(), any())).thenReturn(terminal);
        when(fixture.executions.compareAndSet(eq(cancelled), eq(terminal), eq("broker"), eq(7L)))
                .thenReturn(terminal);
        fixture.dispatcher.beginDispatch(fixture.context, cancelled, Fixture.PAYLOAD,
                fixture.grant, null, "channel");
        assertEquals(List.of("discard"), fixture.events);
        verify(fixture.state, never()).settleExecution(any(), any());
        verify(fixture.state).settleUnstartedBackgroundSiblings("execution", cancelledResult);
        verify(fixture.transport, never()).executeV3(any(), any(), any(), any(), any());
    }

    @Test
    @Timeout(15)
    void sharedWaitCleanupKeepsAChannelOwnedByAnotherDispatcher() {
        var fixture = Fixture.forSharedExtensionWorkspace();
        var ticks = new ArrayList<Runnable>();
        when(fixture.scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS)))
                .thenAnswer(call -> {
                    ticks.add(call.getArgument(0));
                    return mock(ScheduledFuture.class);
                });
        when(fixture.executions.claimValidatedDispatch(eq("execution"), eq("broker"), eq(Fixture.LEASE), any()))
                .thenReturn(null);
        var other = mock(ToolExecutionRecord.class);
        when(other.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
        when(other.getDispatchOwner()).thenReturn("other-broker");
        when(other.getDispatchGeneration()).thenReturn(8L);
        when(other.sameIdentity(any())).thenReturn(true);
        when(fixture.executions.findByExecutionCallId("execution")).thenReturn(other);
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD,
                fixture.grant,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of(
                        "digest", "run_shell_command"),
                "channel");
        ticks.getFirst().run();
        verify(fixture.executions, org.mockito.Mockito.atLeast(2))
                .findByExecutionCallId("execution");
        assertEquals(List.of(), fixture.events);
    }

    @Test
    @Timeout(15)
    void sharedWaitCleanupDiscardsAnOpenedChannelWhenCloseSettlesTheRecord() {
        var fixture = Fixture.forSharedExtensionWorkspace();
        when(fixture.scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS)))
                .thenReturn(mock(ScheduledFuture.class));
        var current = new AtomicReference<ToolExecutionRecord>(fixture.prepared);
        when(fixture.prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(fixture.executions.findByExecutionCallId("execution")).thenAnswer(call -> current.get());
        when(fixture.executions.claimValidatedDispatch(eq("execution"), eq("broker"), eq(Fixture.LEASE), any()))
                .thenReturn(null);
        var settled = mock(ToolExecutionRecord.class);
        when(settled.getState()).thenReturn(ToolExecutionRecord.State.SETTLED);
        when(settled.getDispatchOwner()).thenReturn(null);
        when(settled.isTerminal()).thenReturn(true);
        when(fixture.executions.settlePrepared(eq(fixture.prepared), any(), any()))
                .thenAnswer(call -> {
                    current.set(settled);
                    return settled;
                });
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD,
                fixture.grant,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of(
                        "digest", "run_shell_command"),
                "channel");
        fixture.dispatcher.cancelPendingOperations();
        long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        while (!fixture.events.contains("discard") && System.nanoTime() < deadline) {
            Thread.onSpinWait();
        }
        assertEquals(List.of("discard"), fixture.events);
    }

    @Test
    @Timeout(15)
    void failedDiscardIsSurfacedWithoutMarkingWorkerFailed() {
        var fixture = new Fixture();
        fixture.channel = new CompletableFuture<>();
        fixture.failDiscard = true;
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD, fixture.grant);
        fixture.closed.set(true);
        fixture.channel.complete("channel");

        assertEquals(List.of("begin", "discard"), fixture.events);
        assertNotNull(fixture.settled.get());
        assertEquals("not_started", fixture.settled.get().get("executionStatus"));
        verify(fixture.state, never()).markUnknown(any());
        verify(fixture.registry, never()).workerFailed(any());
        verifyNoInteractions(fixture.transport);
    }

    @Test
    @Timeout(15)
    void skippedChannelWithConcurrentlySettledRecordStillDiscards() {
        var fixture = new Fixture();
        var terminal = mock(ToolExecutionRecord.class);
        when(terminal.isTerminal()).thenReturn(true);
        when(terminal.getDispatchOwner()).thenReturn("broker");
        when(terminal.getDispatchGeneration()).thenReturn(7L);
        when(terminal.sameIdentity(any())).thenReturn(true);
        when(terminal.sameAuthorization(any())).thenReturn(true);
        when(fixture.executions.findByExecutionCallId("execution")).thenReturn(terminal);
        when(fixture.state.settleExecution(any(), any())).thenReturn(false);
        fixture.closed.set(true);
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD,
                fixture.grant, null, "channel");

        verify(fixture.state, org.mockito.Mockito.timeout(2_000))
                .settleExecution(eq(fixture.executing), any());
        assertEquals(List.of("discard"), fixture.events);
        assertNull(fixture.unknown.get());
        verify(fixture.registry, never()).workerFailed(any());
        verifyNoInteractions(fixture.transport);
    }

    @Test
    void settleExecutionAdoptsItsExpiredClaimBeforeSettling() {
        var records = mock(ToolExecutionRepository.class);
        var state = new RuntimeExecutionState(mock(RuntimeBindingRepository.class),
                mock(RuntimeSessionRepository.class), records, mock(RuntimeTransport.class),
                "broker", Duration.ofSeconds(60),
                Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC), null);
        var original = mock(ToolExecutionRecord.class);
        when(original.getExecutionCallId()).thenReturn("execution");
        when(original.getDispatchGeneration()).thenReturn(7L);
        when(original.getDispatchOwner()).thenReturn("broker");
        when(original.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
        when(original.isTerminal()).thenReturn(false);
        when(original.sameIdentity(original)).thenReturn(true);
        when(original.sameAuthorization(original)).thenReturn(true);
        when(original.getLastSequence()).thenReturn(0L);
        var replacement = mock(ToolExecutionRecord.class);
        when(original.withResult(any(), anyLong(), any())).thenReturn(replacement);
        when(records.findByExecutionCallId("execution")).thenReturn(original);
        when(records.compareAndSet(eq(original), eq(replacement), eq("broker"), eq(7L)))
                .thenReturn(null);
        var adopted = mock(ToolExecutionRecord.class);
        when(adopted.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
        when(adopted.getDispatchOwner()).thenReturn("broker");
        when(adopted.getDispatchGeneration()).thenReturn(7L);
        when(adopted.isTerminal()).thenReturn(false);
        when(adopted.sameIdentity(original)).thenReturn(true);
        when(adopted.sameAuthorization(original)).thenReturn(true);
        when(records.adoptDispatch("execution", "broker", Duration.ofSeconds(60)))
                .thenReturn(adopted);
        var settled = mock(ToolExecutionRecord.class);
        when(adopted.withResult(any(), anyLong(), any())).thenReturn(settled);
        when(records.compareAndSet(eq(adopted), eq(settled), eq("broker"), eq(7L)))
                .thenReturn(settled);

        assertTrue(state.settleExecution(original, Map.of("executionStatus", "not_started")));
        verify(records).adoptDispatch("execution", "broker", Duration.ofSeconds(60));
        verify(records, org.mockito.Mockito.times(2))
                .compareAndSet(any(), any(), eq("broker"), eq(7L));
    }

    @Test
    @Timeout(15)
    void closedBrokerSkipsAndDiscardsAnAlreadyOpenedChannel() {
        var fixture = new Fixture();
        fixture.closed.set(true);
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD,
                fixture.grant, null, "channel");

        verify(fixture.state, org.mockito.Mockito.timeout(2_000)).settleExecution(
                eq(fixture.executing), argThat(result ->
                        "not_started".equals(result.get("executionStatus"))));
        assertNull(fixture.unknown.get());
        assertEquals(List.of("discard"), fixture.events);
        verify(fixture.registry, never()).workerFailed(any());
        verify(fixture.transport, never()).executeV3(any(), any(), any(), any(), any());
    }

    @Test
    @Timeout(15)
    void claimLostBeforeTheMoveLeavesTheCallUnknownWithoutPublishing() {
        var fixture = new Fixture();
        // A takeover re-granted the claim between the Shell's answer and the
        // move. The new owner is the one that has to move these bytes; writing
        // over its claim would publish a result it does not own.
        var taken = mock(ToolExecutionRecord.class);
        when(taken.getExecutionCallId()).thenReturn("execution");
        when(taken.getDispatchOwner()).thenReturn("broker");
        when(taken.getDispatchGeneration()).thenReturn(8L);
        fixture.answer.complete(Map.of("state", "settled", "result", fixture.workerEnvelope()));
        when(fixture.executions.findByExecutionCallId("execution")).thenReturn(taken);
        fixture.dispatch();

        assertNull(fixture.settled.get());
        assertEquals("execution", fixture.unknown.get());
        assertEquals(List.of("begin", "execute"), fixture.events);
    }

    @Test
    @Timeout(15)
    void renewalPushesTheGrantsHorizonToTheWorkerChannelAndTheShellStillSettles() throws Exception {
        var fixture = new Fixture();
        // A foreground command longer than one dispatch lease: the tick renews
        // the claim, and the channel's own horizon has to move with it or the
        // capture closes mid-command and the drain can never finish.
        var renewed = new CountDownLatch(1);
        fixture.onRenew = renewed::countDown;
        fixture.holdExecute = true;
        var dispatched = Thread.ofPlatform().start(fixture::dispatch);
        assertTrue(fixture.shellStarted.await(5, TimeUnit.SECONDS), "The Shell never started");

        fixture.tick.run();
        assertTrue(renewed.await(5, TimeUnit.SECONDS), "The channel horizon was never pushed");
        assertEquals(fixture.grant, fixture.renewedGrant.get(),
                "The renewal rechecks the grant and pushes that grant's current horizon");

        fixture.answer.complete(Map.of("state", "settled", "result", fixture.workerEnvelope()));
        dispatched.join(10_000);
        assertEquals(fixture.publishedEnvelope(), fixture.settled.get());
        assertTrue(fixture.events.contains("drain"));
    }

    @Test
    @Timeout(15)
    void resumedShellMovesItsCaptureWithoutStartingTheCommandAgain() {
        var fixture = new Fixture();
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var evidence = new DeploymentEvidence(target, Clock.fixed(Instant.EPOCH, ZoneOffset.UTC));
        evidence.replace(1, new DeploymentEvidence.Snapshot(target, Instant.MAX, Instant.MAX));
        evidence.replace(2, null);
        when(fixture.registry.deploymentEvidence()).thenReturn(evidence);
        fixture.statusAnswers.add(CompletableFuture.completedFuture(Map.of("state", "executing")));
        fixture.statusAnswers.add(CompletableFuture.completedFuture(Map.of(
                "state", "settled", "result", fixture.workerEnvelope())));
        when(fixture.executions.adoptDispatch("execution", "broker", Fixture.LEASE))
                .thenReturn(fixture.executing);
        fixture.dispatcher.resumeExternalShell(fixture.context, fixture.executing, fixture.grant, null);
        fixture.awaitOutcome();

        assertEquals(List.of("begin", "status", "status", "drain", "published"), fixture.events);
        assertEquals(fixture.publishedEnvelope(), fixture.settled.get());
        assertNull(fixture.unknown.get());
        verify(fixture.registry, never()).deploymentEvidence();
    }

    @Test
    void shellAnotherBrokerStillHoldsIsNotResumed() {
        var fixture = new Fixture();
        fixture.dispatcher.resumeExternalShell(fixture.context, fixture.executing, fixture.grant, null);

        assertEquals(List.of(), fixture.events);
        assertNull(fixture.settled.get());
        assertNull(fixture.unknown.get());
    }

    @Test
    @Timeout(15)
    void aFailureWhileClosingLeavesTheShellToTheNextBroker() throws Exception {
        var fixture = new Fixture();
        fixture.holdExecute = true;
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD, fixture.grant, null, null);
        assertTrue(fixture.shellStarted.await(5, TimeUnit.SECONDS));

        fixture.closed.set(true);
        fixture.dispatcher.releaseExternalShells();
        verify(fixture.executions).renewDispatch("execution", "broker", 7L, Duration.ofMillis(1));
        fixture.answer.completeExceptionally(new RuntimeBrokerException(409, "refused", "Refused", false));

        assertNull(fixture.settled.get());
        assertNull(fixture.unknown.get());
    }

    @Test
    void aRenewalThatFailsWhileClosingDoesNotFenceTheShell() throws Exception {
        var fixture = new Fixture();
        fixture.holdExecute = true;
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD, fixture.grant, null, null);
        assertTrue(fixture.shellStarted.await(5, TimeUnit.SECONDS));
        when(fixture.executions.renewDispatch("execution", "broker", 7L, Fixture.LEASE)).thenAnswer(call -> {
            fixture.closed.set(true);
            return null;
        });
        clearInvocations(fixture.executions);

        fixture.tick.run();

        verify(fixture.executions, never()).claimDispatch(any(), any(), any());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void aBrokerThatClosesDuringATakeoverLeavesTheShellToTheNextOne(boolean providerClosed) {
        var fixture = new Fixture();
        when(fixture.executions.adoptDispatch("execution", "broker", Fixture.LEASE)).thenAnswer(call -> {
            fixture.closed.set(true);
            if (providerClosed) {
                when(fixture.provisioner.isUsable(fixture.lease)).thenReturn(false);
            } else {
                when(fixture.renewalScheduler.scheduleWithFixedDelay(any(Runnable.class), anyLong(), anyLong(),
                        eq(TimeUnit.MILLISECONDS))).thenThrow(new RejectedExecutionException());
            }
            return fixture.executing;
        });
        try {
            fixture.dispatcher.resumeExternalShell(fixture.context, fixture.executing, fixture.grant, null);
        } catch (RuntimeBrokerException refused) {
            assertEquals("runtime_execution_dispatch_failed", refused.getCode());
        }

        assertNull(fixture.unknown.get());
        assertNull(fixture.settled.get());
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> capture(Map<String, Object> envelope) {
        return (Map<String, Object>) envelope.get("capture");
    }

    @Test
    @Timeout(15)
    void withdrawnBeforeChannelNeverOpensIt() {
        var fixture = new Fixture();
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var evidence = new DeploymentEvidence(target, Clock.fixed(Instant.EPOCH, ZoneOffset.UTC));
        when(fixture.registry.deploymentEvidence()).thenReturn(evidence);
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD, fixture.grant);
        fixture.awaitOutcome();
        assertEquals(List.of(), fixture.events);
        org.mockito.Mockito.verifyNoInteractions(fixture.transport);
        assertEquals("not_started", fixture.settled.get().get("executionStatus"));
        assertNull(fixture.unknown.get());
    }

    @Test
    @Timeout(15)
    void withdrawalWhileOpeningChannelAfterHandoffStillDispatches() {
        var fixture = new Fixture();
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var evidence = spy(new DeploymentEvidence(target, Clock.fixed(Instant.EPOCH, ZoneOffset.UTC)));
        evidence.replace(1, new DeploymentEvidence.Snapshot(target, Instant.MAX, Instant.MAX));
        when(fixture.registry.deploymentEvidence()).thenReturn(evidence);
        fixture.channel = new CompletableFuture<>();
        fixture.answer.complete(Map.of("state", "settled", "result", fixture.workerEnvelope()));
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD, fixture.grant);
        assertEquals(List.of("begin"), fixture.events);
        evidence.replace(2, null);
        fixture.channel.complete("channel");
        fixture.awaitOutcome();
        assertEquals(fixture.publishedEnvelope(), fixture.settled.get());
        assertTrue(fixture.events.contains("drain"));
        assertTrue(fixture.events.contains("published"));
        assertNull(fixture.unknown.get());
        verify(fixture.transport).executeV3(any(), any(), any(), any(), any());
        verify(evidence).handoff(any());
    }

    @Test
    @Timeout(15)
    void withdrawnAfterServiceChannelHandoffStillDispatchesAndFinalizes() {
        var fixture = new Fixture();
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var evidence = new DeploymentEvidence(target, Clock.fixed(Instant.EPOCH, ZoneOffset.UTC));
        evidence.replace(1, new DeploymentEvidence.Snapshot(target, Instant.MAX, Instant.MAX));
        evidence.replace(2, null);
        when(fixture.registry.deploymentEvidence()).thenReturn(evidence);
        fixture.answer.complete(Map.of("state", "settled", "result", fixture.workerEnvelope()));
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, Fixture.PAYLOAD, fixture.grant,
                null, "channel");
        fixture.awaitOutcome();
        assertEquals(fixture.publishedEnvelope(), fixture.settled.get());
        assertEquals(List.of("execute", "drain", "published"), fixture.events);
        assertNull(fixture.unknown.get());
        verify(fixture.registry, never()).deploymentEvidence();
    }

    /**
     * Drives one claimed dispatch over the external Shell lane. The producer and
     * the publication verifier are the real collaborators' contract, stubbed at
     * their boundary: what is under test is the Broker's sequencing of begin,
     * execute, move and settle, not the store's own SQL.
     */
    private static final class Fixture {
        private final RuntimeBindingRegistry registry = mock(RuntimeBindingRegistry.class);
        private CompletableFuture<String> channel = CompletableFuture.completedFuture("channel");
        private static final Duration LEASE = Duration.ofSeconds(60);
        private static final Map<String, Object> REFERENCE = Map.of(
                "sessionId", "runtime", "promptId", "turn", "callId", "call",
                "argsDigest", "sha256:" + "a".repeat(64),
                "dispatchMode", "deferred_v3", "publicationId", "publication",
                "payloadDigest", "sha256:" + "b".repeat(64));
        private static final Map<String, Object> PAYLOAD = Map.of(
                "toolName", "run_shell_command", "input", Map.of("command", "printf witness"));

        private final List<String> events = new ArrayList<>();
        private final AtomicReference<Map<String, Object>> settled = new AtomicReference<>();
        private final AtomicReference<String> unknown = new AtomicReference<>();
        private final CompletableFuture<Map<String, Object>> answer = new CompletableFuture<>();
        private final List<CompletableFuture<Map<String, Object>>> statusAnswers = new ArrayList<>();
        private boolean finished;
        private boolean failDrain;
        private boolean failBegin;
        private boolean failDiscard;
        private boolean retryableBeginFailure;
        private boolean holdExecute;
        private volatile Runnable onFinished = () -> { };
        private Runnable onRenew = () -> { };
        private final CountDownLatch shellStarted = new CountDownLatch(1);
        private final AtomicReference<RuntimePublicationGrant> renewedGrant = new AtomicReference<>();
        private Runnable tick = () -> { };

        private final RuntimeLease lease = mock(RuntimeLease.class);
        private final RuntimeSession session = mock(RuntimeSession.class);
        private final RuntimeBindingRecord binding = mock(RuntimeBindingRecord.class);
        private final SessionContext context = mock(SessionContext.class);
        private final ToolExecutionRecord prepared = mock(ToolExecutionRecord.class);
        private final ToolExecutionRecord executing = mock(ToolExecutionRecord.class);
        private final ToolExecutionRepository executions = mock(ToolExecutionRepository.class);
        private final RuntimeTransport transport = mock(RuntimeTransport.class);
        private final RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        private final ScheduledExecutorService scheduler = mock(ScheduledExecutorService.class);
        private final ScheduledExecutorService renewalScheduler = mock(ScheduledExecutorService.class);
        private final RuntimeExecutionState state = mock(RuntimeExecutionState.class);
        private final RuntimePublicationGrant grant = new RuntimePublicationGrant(
                "publication", "token", "http://127.0.0.1:1", Map.of(
                        "sessionKey", Map.of("tenantId", "tenant", "sessionId", "harness"),
                        "turnId", "turn", "executionCallId", "execution",
                        "bindingGeneration", "1", "captureId", "capture-a"),
                Instant.parse("2026-11-01T01:00:00Z").toEpochMilli());
        private final AtomicBoolean closed = new AtomicBoolean();
        private final RuntimeExecutionDispatcher dispatcher;

        private Fixture() {
            this(new RuntimeScope("tenant", "storage", "1", "/workspace",
                    WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session"), "harness");
        }

        private static Fixture forSharedExtensionWorkspace() {
            return new Fixture(new RuntimeScope("tenant", "storage", "1", "/workspace",
                    com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST,
                    "workspace"), null);
        }

        private Fixture(RuntimeScope scope, String isolationKey) {
            var bindings = mock(RuntimeBindingRepository.class);
            var sessions = mock(RuntimeSessionRepository.class);
            // The external placement names its registered storage as the
            // workspace id; a mismatch there is not this lane at all.
            when(binding.getRequest()).thenReturn(new RuntimeProvisionRequest(
                    scope, isolationKey, "external-workspace", "storage"));
            when(context.binding()).thenReturn(binding);
            when(context.session()).thenReturn(session);
            when(context.lease()).thenReturn(lease);
            when(session.getScope()).thenReturn(scope);
            when(session.getHarnessSessionId()).thenReturn("harness");
            for (var record : new ToolExecutionRecord[] {prepared, executing}) {
                when(record.getExecutionCallId()).thenReturn("execution");
                when(record.getReference()).thenReturn(REFERENCE);
                when(record.getDispatchOwner()).thenReturn("broker");
                when(record.getDispatchGeneration()).thenReturn(7L);
                when(record.getBindingId()).thenReturn("binding");
                when(record.getRuntimeGeneration()).thenReturn(1L);
                // The claim's own owner and generation are what fence the
                // move; identity is not what these cases vary.
                when(record.sameIdentity(any())).thenReturn(true);
                when(record.sameAuthorization(any())).thenReturn(true);
            }
            when(binding.getBindingId()).thenReturn("binding");
            when(binding.getGeneration()).thenReturn(1L);
            when(prepared.getState()).thenReturn(ToolExecutionRecord.State.DISPATCHING);
            when(executing.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
            when(executions.claimDispatch("execution", "broker", LEASE)).thenReturn(prepared, executing);
            when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), eq(LEASE), any()))
                    .thenReturn(prepared);
            when(bindings.authorizeDispatch(sessions, executions, prepared, "broker", 7L))
                    .thenReturn(executing);
            when(executions.findByExecutionCallId("execution")).thenReturn(executing);
            when(provisioner.isUsable(lease)).thenReturn(true);
            when(transport.executeV3(eq(lease), eq(session), eq(REFERENCE), eq(PAYLOAD), any()))
                    .thenAnswer(call -> {
                        events.add("execute");
                        shellStarted.countDown();
                        return answer;
                    });
            when(executions.renewDispatch("execution", "broker", 7L, LEASE))
                    .thenReturn(executing);
            when(transport.statusV3(lease, session, REFERENCE, 0)).thenAnswer(call -> {
                events.add("status");
                return statusAnswers.isEmpty()
                        ? CompletableFuture.completedFuture(Map.of("state", "executing"))
                        : statusAnswers.remove(0);
            });
            // Every scheduled poll runs inline, so a case never waits on a real
            // backoff to observe the next status answer.
            when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS)))
                    .thenAnswer(call -> {
                        call.<Runnable>getArgument(0).run();
                        return mock(ScheduledFuture.class);
                    });
            // The tick is driven by hand: a case decides when a lease has
            // elapsed instead of waiting a third of one.
            when(renewalScheduler.scheduleWithFixedDelay(any(Runnable.class), anyLong(), anyLong(),
                    eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
                        tick = call.getArgument(0);
                        return mock(ScheduledFuture.class);
                    });

            org.mockito.Mockito.doAnswer(call -> {
                settled.set(call.getArgument(1));
                return true;
            }).when(state).settleExecution(any(), any());
            org.mockito.Mockito.doAnswer(call -> {
                unknown.set(call.<ToolExecutionRecord>getArgument(0).getExecutionCallId());
                return null;
            }).when(state).markUnknown(any());

            dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings, sessions,
                    executions, provisioner, transport, verifier(), "broker", LEASE,
                    Duration.ofMinutes(30),
                    Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                    scheduler, renewalScheduler, closed);
        }

        /** The worker's own settled envelope: its manifest ref is worker-local. */
        private Map<String, Object> workerEnvelope() {
            return Map.of("executionStatus", "success", "responseParts", List.of(),
                    "capture", Map.of("captureStatus", "complete", "manifest", "worker-manifest"));
        }

        /** The control plane's rebuilt envelope, which the drain finished with. */
        private Map<String, Object> publishedEnvelope() {
            return Map.of("executionStatus", "success", "responseParts", List.of(),
                    "capture", Map.of("captureStatus", "complete",
                            "manifest", "control-plane-manifest"));
        }

        private RuntimePublicationVerifier verifier() {
            var producer = new ExternalShellPublication() {
                public CompletableFuture<String> begin(RuntimeLease lease, RuntimeBindingRecord binding,
                        ToolExecutionRecord execution, RuntimePublicationGrant grant) {
                    events.add("begin");
                    return failBegin
                            ? CompletableFuture.failedFuture(new RuntimeBrokerException(
                                    409, "external_shell_publication_unavailable",
                                    "Channel refused", false))
                            : retryableBeginFailure
                            ? CompletableFuture.failedFuture(new RuntimeBrokerException(
                                    503, "external_shell_publication_unavailable",
                                    "Channel temporarily unavailable", true))
                            : channel;
                }

                public CompletableFuture<Void> renew(RuntimeLease lease, RuntimeBindingRecord binding,
                        RuntimePublicationGrant grant, String channelId) {
                    assertEquals("channel", channelId);
                    renewedGrant.set(grant);
                    onRenew.run();
                    return CompletableFuture.completedFuture(null);
                }

                public CompletableFuture<Void> drain(RuntimeLease lease, RuntimeBindingRecord binding,
                        ToolExecutionRecord execution, RuntimePublicationGrant grant,
                        String channelId, Map<String, Object> result) {
                    events.add("drain");
                    assertEquals("channel", channelId);
                    assertEquals(workerEnvelope(), result, "The move carries the worker's own envelope");
                    if (failDrain) {
                        return CompletableFuture.failedFuture(new RuntimeBrokerException(
                                409, "external_shell_publication_conflict", "Move refused", false));
                    }
                    finished = true;
                    return CompletableFuture.completedFuture(null);
                }

                public CompletableFuture<Void> discard(RuntimeLease lease, RuntimeBindingRecord binding,
                        ToolExecutionRecord execution, RuntimePublicationGrant grant) {
                    events.add(failDiscard && settled.get() == null
                            ? "discard-before-settle"
                            : "discard");
                    return failDiscard
                            ? CompletableFuture.failedFuture(new RuntimeBrokerException(
                                    503, "external_shell_publication_unavailable",
                                    "Discard unavailable", true))
                            : CompletableFuture.completedFuture(null);
                }
            };
            return new RuntimePublicationVerifier() {
                public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                        String publicationId, String token) {
                    return grant;
                }

                public Map<String, Object> finished(ToolExecutionRecord execution) {
                    if (!finished) {
                        return null;
                    }
                    onFinished.run();
                    events.add("published");
                    return publishedEnvelope();
                }

                public ExternalShellPublication externalShell() {
                    return producer;
                }
            };
        }

        private void dispatch() {
            if (!holdExecute && !answer.isDone()) {
                answer.complete(Map.of("state", "settled", "result", workerEnvelope()));
            }
            dispatcher.beginDispatch(context, prepared, PAYLOAD, grant, null, null);
            awaitOutcome();
        }

        private void awaitOutcome() {
            // beginDispatch owns its stage and returns void, so the lane's own
            // terminal write is the only completion signal a caller has.
            long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
            while (settled.get() == null && unknown.get() == null) {
                if (System.nanoTime() > deadline) {
                    throw new AssertionError("Dispatch did not settle: " + events);
                }
                Thread.onSpinWait();
            }
        }
    }
}
