package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.ExecutionReconciliation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class RuntimeExecutionReconcilerTest {
    @Test
    @Timeout(15)
    void droppedMeasurementRetryAfterSchedulerShutdownStillCompletesWithinTheOperationBudget() {
        var scheduler = mock(ScheduledExecutorService.class);
        var registry = mock(RuntimeBindingRegistry.class);
        var state = mock(RuntimeExecutionState.class);
        var executions = mock(ToolExecutionRepository.class);
        var transport = mock(RuntimeTransport.class);
        var original = mock(ToolExecutionRecord.class);
        var context = mock(SessionContext.class);
        var session = mock(RuntimeSession.class);
        var lease = mock(RuntimeLease.class);
        var closed = new AtomicBoolean();
        Clock clock = Clock.systemUTC();
        when(original.isSettled()).thenReturn(true);
        when(original.getReference()).thenReturn(Map.of("resultProtocol", 4));
        when(original.getResult()).thenReturn(Map.of("executionStatus", "success"));
        when(original.getExecutionCallId()).thenReturn("execution");
        when(original.getHarnessSessionId()).thenReturn("harness");
        when(original.getRuntimeSessionId()).thenReturn("runtime");
        when(registry.requireReadySession("harness", "runtime")).thenReturn(CompletableFuture.completedFuture(context));
        when(state.requireExecution(context, "execution")).thenReturn(original);
        when(context.session()).thenReturn(session);
        when(context.lease()).thenReturn(lease);
        when(transport.statusV4(eq(lease), eq(session), any(), eq(0L)))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "executing", "lastSequence", 1L)));
        var reconciler = new RuntimeExecutionReconciler(registry, state, executions,
                mock(RuntimeProvisioner.class), transport, null, Duration.ofMillis(100), clock, scheduler,
                closed, new ExecutionObservationCooldown(clock, scheduler));
        var waiting = reconciler.measuredResult(original, 0).toCompletableFuture();
        closed.set(true);
        reconciler.cancelPendingOperations();
        scheduler.shutdownNow();
        var failure = assertThrows(ExecutionException.class, () -> waiting.get(2, TimeUnit.SECONDS));
        assertTrue(failure.getCause() instanceof TimeoutException);
    }

    @Test
    @Timeout(15)
    void settledNotStartedMeasuredResultSkipsWorkerStatus() {
        var registry = mock(RuntimeBindingRegistry.class);
        var transport = mock(RuntimeTransport.class);
        var original = mock(ToolExecutionRecord.class);
        when(original.isSettled()).thenReturn(true);
        when(original.getReference()).thenReturn(Map.of("resultProtocol", 4));
        when(original.getResult()).thenReturn(Map.of("executionStatus", "not_started"));
        var clock = Clock.systemUTC();
        var reconciler = new RuntimeExecutionReconciler(registry, mock(RuntimeExecutionState.class),
                mock(ToolExecutionRepository.class), mock(RuntimeProvisioner.class), transport, null,
                Duration.ofSeconds(10), clock, mock(ScheduledExecutorService.class), new AtomicBoolean(),
                new ExecutionObservationCooldown(clock, mock(ScheduledExecutorService.class)));
        assertEquals(original, reconciler.measuredResult(original, 0).toCompletableFuture().join());
        assertEquals(Map.of("state", "settled"),
                reconciler.acknowledgeMeasured(mock(SessionContext.class), original, Map.of())
                        .toCompletableFuture().join());
        verifyNoInteractions(registry, transport);
    }

    @Test
    @Timeout(15)
    void settledCancelledMeasuredResultSkipsWorkerStatus() {
        var registry = mock(RuntimeBindingRegistry.class);
        var transport = mock(RuntimeTransport.class);
        var original = mock(ToolExecutionRecord.class);
        when(original.isSettled()).thenReturn(true);
        when(original.getReference()).thenReturn(Map.of("resultProtocol", 4));
        when(original.getResult()).thenReturn(Map.of("executionStatus", "cancelled"));
        var clock = Clock.systemUTC();
        var reconciler = new RuntimeExecutionReconciler(registry, mock(RuntimeExecutionState.class),
                mock(ToolExecutionRepository.class), mock(RuntimeProvisioner.class), transport, null,
                Duration.ofSeconds(10), clock, mock(ScheduledExecutorService.class), new AtomicBoolean(),
                new ExecutionObservationCooldown(clock, mock(ScheduledExecutorService.class)));
        assertEquals(original, reconciler.measuredResult(original, 0).toCompletableFuture().join());
        assertEquals(Map.of("state", "settled"),
                reconciler.acknowledgeMeasured(mock(SessionContext.class), original, Map.of())
                        .toCompletableFuture().join());
        verifyNoInteractions(registry, transport);
    }

    @Test
    @Timeout(15)
    void settledMeasuredWithDiagnosticsStillAcknowledgesWorker() {
        var registry = mock(RuntimeBindingRegistry.class);
        var transport = mock(RuntimeTransport.class);
        var original = mock(ToolExecutionRecord.class);
        var context = mock(SessionContext.class);
        var session = mock(RuntimeSession.class);
        var lease = mock(RuntimeLease.class);
        Map<String, Object> reference = Map.of("resultProtocol", 4);
        Map<String, Object> result = Map.of(
                "executionStatus", "not_started",
                RuntimeToolMeasurements.FIELD, Map.of(
                        "protocolVersion", 4,
                        "executionProtocol", 2,
                        "measurements", Map.of(),
                        "resultDigest", "0".repeat(64)));
        when(original.isSettled()).thenReturn(true);
        when(original.getReference()).thenReturn(reference);
        when(original.getResult()).thenReturn(result);
        when(context.lease()).thenReturn(lease);
        when(context.session()).thenReturn(session);
        when(transport.acknowledgeV4(eq(lease), eq(session), eq(reference), eq(result), eq(Map.of())))
                .thenReturn(CompletableFuture.completedFuture(null));
        var clock = Clock.systemUTC();
        var reconciler = new RuntimeExecutionReconciler(registry, mock(RuntimeExecutionState.class),
                mock(ToolExecutionRepository.class), mock(RuntimeProvisioner.class), transport, null,
                Duration.ofSeconds(10), clock, mock(ScheduledExecutorService.class), new AtomicBoolean(),
                new ExecutionObservationCooldown(clock, mock(ScheduledExecutorService.class)));
        assertEquals(original, reconciler.measuredResult(original, 0).toCompletableFuture().join());
        assertEquals(Map.of("state", "settled"),
                reconciler.acknowledgeMeasured(context, original, Map.of())
                        .toCompletableFuture().join());
        verify(transport).acknowledgeV4(eq(lease), eq(session), eq(reference), eq(result), eq(Map.of()));
        verifyNoInteractions(registry);
    }

    @ParameterizedTest
    @CsvSource({"false,false", "false,true", "true,false", "true,true"})
    @Timeout(15)
    void anObserverDuringCooldownStampJoinsTheLookupInsteadOfCallingTheWorkerAgain(boolean failed, boolean measured) throws Exception {
        var scheduler = Executors.newSingleThreadScheduledExecutor();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var closed = new AtomicBoolean();
        Clock clock = Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC);
        var cooldown = spy(new ExecutionObservationCooldown(clock, scheduler));
        doAnswer(call -> {
            entered.countDown();
            assertTrue(release.await(5, TimeUnit.SECONDS), "cooldown stamp was not released");
            return call.callRealMethod();
        }).when(cooldown).stamp(eq("execution"), any());

        var registry = mock(RuntimeBindingRegistry.class);
        var state = mock(RuntimeExecutionState.class);
        var executions = mock(ToolExecutionRepository.class);
        var provisioner = mock(RuntimeProvisioner.class);
        var transport = mock(RuntimeTransport.class);
        var unknown = mock(ToolExecutionRecord.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var lease = mock(RuntimeLease.class);
        when(unknown.getExecutionCallId()).thenReturn("execution");
        when(unknown.getState()).thenReturn(ToolExecutionRecord.State.UNKNOWN);
        when(unknown.getBindingId()).thenReturn("binding");
        when(unknown.getRuntimeGeneration()).thenReturn(7L);
        when(unknown.getReference()).thenReturn(measured ? Map.of("callId", "call", "resultProtocol", 4) : Map.of("callId", "call"));
        when(state.requireOwnedExecution("harness", "runtime", "execution")).thenReturn(unknown);
        when(executions.findByExecutionCallId("execution")).thenReturn(unknown);
        when(registry.session("runtime")).thenReturn(CompletableFuture.completedFuture(context));
        when(registry.hasBinding("binding")).thenReturn(true);
        when(context.session()).thenReturn(session);
        when(context.binding()).thenReturn(binding);
        when(context.lease()).thenReturn(lease);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(binding.getBindingId()).thenReturn("binding");
        when(binding.getGeneration()).thenReturn(7L);
        when(provisioner.isUsable(lease)).thenReturn(true);
        var answer = new CompletableFuture<Map<String, Object>>();
        var lookups = new AtomicInteger();
        if (measured) {
            when(transport.statusV4(eq(lease), eq(session), any(), eq(0L))).thenAnswer(call -> {
                lookups.incrementAndGet();
                return answer;
            });
        } else {
            when(transport.status(eq(lease), eq(session), any(), eq(0L))).thenAnswer(call -> {
                lookups.incrementAndGet();
                return answer;
            });
        }
        var reconciler = new RuntimeExecutionReconciler(registry, state, executions, provisioner, transport,
                null, Duration.ofSeconds(10), clock, scheduler, closed, cooldown);
        Thread completer = null;
        try {
            var first = reconciler.observeExecution("harness", "runtime", "execution").toCompletableFuture();
            completer = Thread.ofPlatform().start(() -> {
                if (failed) {
                    answer.completeExceptionally(new IllegalStateException("worker unavailable"));
                } else {
                    answer.complete(measured ? Map.of("state", "executing", "lastSequence", 1L) : Map.of("state", "executing"));
                }
            });
            assertTrue(entered.await(5, TimeUnit.SECONDS), "lookup never reached cooldown stamp");
            var submitted = CompletableFuture.supplyAsync(() -> reconciler.observeExecution(
                    "harness", "runtime", "execution").toCompletableFuture());
            var joined = submitted.get(1, TimeUnit.SECONDS);
            assertEquals(1, lookups.get(), "a caller escaped between reservation removal and cooldown stamp");
            assertFalse(joined.isDone());
            release.countDown();
            completer.join(2000);
            assertFalse(completer.isAlive());
            if (failed) {
                assertThrows(CompletionException.class, first::join);
                assertThrows(CompletionException.class, joined::join);
                // The lookup and both callers report the lost Worker.
                verify(registry, times(3)).workerFailed("binding");
            } else {
                assertEquals("executing", first.get(2, TimeUnit.SECONDS).getRuntimeState());
                assertEquals("executing", joined.get(2, TimeUnit.SECONDS).getRuntimeState());
            }
            assertEquals(ExecutionReconciliation.Outcome.UNRESOLVED,
                    reconciler.observeExecution("harness", "runtime", "execution").toCompletableFuture()
                            .get(2, TimeUnit.SECONDS).getOutcome());
            assertEquals(1, lookups.get(), "a sequential observer missed the completed cooldown");
        } finally {
            release.countDown();
            closed.set(true);
            reconciler.cancelPendingOperations();
            scheduler.shutdownNow();
            if (completer != null) {
                completer.join(2000);
            }
        }
    }
}
