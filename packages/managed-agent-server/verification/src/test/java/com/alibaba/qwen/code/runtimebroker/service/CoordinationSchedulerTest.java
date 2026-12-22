package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;

import java.lang.reflect.Field;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class CoordinationSchedulerTest {
    @Test
    @Timeout(15)
    void slowCoordinationCallbackDoesNotStallIndependentScheduledTasks() throws Exception {
        ScheduledExecutorService scheduler = RuntimeBrokerSupport.newScheduler();
        CountDownLatch slowEntered = new CountDownLatch(1);
        CountDownLatch releaseSlow = new CountDownLatch(1);
        try {
            AtomicBoolean slowVirtual = new AtomicBoolean();
            AtomicReference<String> slowName = new AtomicReference<>();
            ScheduledFuture<?> slow = scheduler.schedule(() -> {
                slowVirtual.set(Thread.currentThread().isVirtual());
                slowName.set(Thread.currentThread().getName());
                slowEntered.countDown();
                try {
                    releaseSlow.await(10, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }, 0, TimeUnit.MILLISECONDS);
            assertTrue(slowEntered.await(5, TimeUnit.SECONDS), "slow callback did not start");

            List<ScheduledFuture<String>> fastFutures = new ArrayList<>();
            for (int index = 0; index < 8; index++) {
                int id = index;
                fastFutures.add(scheduler.schedule(() -> {
                    assertTrue(Thread.currentThread().isVirtual(),
                            "coordination callback must run on a virtual thread");
                    assertTrue(Thread.currentThread().getName()
                                    .startsWith("qwen-runtime-broker-coordination-"),
                            "unexpected thread name: " + Thread.currentThread().getName());
                    return "fast-" + id;
                }, 10L + id, TimeUnit.MILLISECONDS));
            }
            for (int index = 0; index < fastFutures.size(); index++) {
                assertEquals("fast-" + index, fastFutures.get(index).get(5, TimeUnit.SECONDS));
            }
            assertEquals(1, releaseSlow.getCount(), "slow callback must still be blocked");
            assertTrue(slowVirtual.get());
            assertTrue(slowName.get().startsWith("qwen-runtime-broker-coordination-"));

            releaseSlow.countDown();
            slow.get(5, TimeUnit.SECONDS);
        } finally {
            releaseSlow.countDown();
            scheduler.shutdownNow();
            assertTrue(scheduler.awaitTermination(5, TimeUnit.SECONDS));
        }
    }

    @Test
    @Timeout(15)
    void tracingContextPropagatesAcrossScheduledVirtualThread() throws Exception {
        ScheduledExecutorService scheduler = RuntimeBrokerSupport.newScheduler();
        SpanRecorder spans = new SpanRecorder();
        try {
            AtomicReference<String> insideSpanId = new AtomicReference<>();
            AtomicBoolean ranVirtual = new AtomicBoolean();
            CompletableFuture<Void> done = new CompletableFuture<>();

            String callerSpanId = spans.tracer.spanBuilder("caller").call(span -> {
                Runnable wrapped = spans.tracer.wrap((Runnable) () -> {
                    ranVirtual.set(Thread.currentThread().isVirtual());
                    insideSpanId.set(spans.tracer.currentContext()
                            .map(ctx -> ctx.spanId()).orElse(null));
                    done.complete(null);
                });
                scheduler.schedule(wrapped, 10, TimeUnit.MILLISECONDS);
                return span.traceContext().orElseThrow().spanId();
            });

            done.get(5, TimeUnit.SECONDS);
            assertTrue(ranVirtual.get());
            assertEquals(callerSpanId, insideSpanId.get());
            assertTrue(spans.tracer.currentContext().isEmpty());
        } finally {
            scheduler.shutdownNow();
            assertTrue(scheduler.awaitTermination(5, TimeUnit.SECONDS));
        }
    }

    @Test
    @Timeout(15)
    void shutdownNowStopsTimerThreadCancelsPendingAndInterruptsInFlight() throws Exception {
        String prefix = "test-coord-shutdown-" + UUID.randomUUID().toString().substring(0, 8);
        CoordinationScheduler scheduler = new CoordinationScheduler(prefix);
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch interrupted = new CountDownLatch(1);
        try {
            scheduler.schedule(() -> {
                entered.countDown();
                try {
                    Thread.sleep(60_000);
                } catch (InterruptedException caught) {
                    interrupted.countDown();
                    Thread.currentThread().interrupt();
                }
            }, 0, TimeUnit.MILLISECONDS);
            assertTrue(entered.await(5, TimeUnit.SECONDS));

            ScheduledFuture<String> farFuture = scheduler.schedule(() -> "never", 60, TimeUnit.SECONDS);
            scheduler.shutdownNow();

            assertTrue(scheduler.isShutdown());
            assertTrue(interrupted.await(5, TimeUnit.SECONDS), "in-flight virtual task was not interrupted");
            assertTrue(farFuture.isCancelled(), "pending delayed task must be cancelled on shutdownNow");
            assertThrows(CancellationException.class, () -> farFuture.get(1, TimeUnit.SECONDS));
            assertThrows(RejectedExecutionException.class,
                    () -> scheduler.schedule(() -> { }, 1, TimeUnit.MILLISECONDS));
            assertThrows(RejectedExecutionException.class, () -> scheduler.execute(() -> { }));
            assertTrue(scheduler.awaitTermination(5, TimeUnit.SECONDS));
            assertTrue(scheduler.isTerminated());

            String timerName = prefix + "-timer";
            await().atMost(Duration.ofSeconds(5)).until(() ->
                    Thread.getAllStackTraces().keySet().stream()
                            .noneMatch(thread -> timerName.equals(thread.getName()) && thread.isAlive()));
        } finally {
            scheduler.shutdownNow();
        }
    }

    @Test
    @Timeout(15)
    void cancelPreventsUnfiredExecutionInterruptsRunningAndStopsPeriodicTasks() throws Exception {
        CoordinationScheduler scheduler = new CoordinationScheduler("test-coord-cancel");
        try {
            AtomicBoolean unfiredRan = new AtomicBoolean();
            ScheduledFuture<?> unfired = scheduler.schedule(() -> unfiredRan.set(true), 200, TimeUnit.MILLISECONDS);
            assertTrue(unfired.cancel(false));
            assertTrue(unfired.isCancelled());
            assertTrue(unfired.isDone());
            assertFalse(unfired.cancel(false));

            CountDownLatch started = new CountDownLatch(1);
            CountDownLatch interrupted = new CountDownLatch(1);
            ScheduledFuture<?> running = scheduler.schedule(() -> {
                started.countDown();
                try {
                    Thread.sleep(60_000);
                } catch (InterruptedException caught) {
                    interrupted.countDown();
                    Thread.currentThread().interrupt();
                }
            }, 0, TimeUnit.MILLISECONDS);
            assertTrue(started.await(5, TimeUnit.SECONDS));
            assertTrue(running.cancel(true));
            assertTrue(interrupted.await(5, TimeUnit.SECONDS));

            AtomicInteger ticks = new AtomicInteger();
            AtomicBoolean overlapDetected = new AtomicBoolean();
            AtomicBoolean active = new AtomicBoolean();
            CountDownLatch threeTicks = new CountDownLatch(3);
            ScheduledFuture<?> periodic = scheduler.scheduleWithFixedDelay(() -> {
                if (!active.compareAndSet(false, true)) {
                    overlapDetected.set(true);
                }
                try {
                    ticks.incrementAndGet();
                    threeTicks.countDown();
                } finally {
                    active.set(false);
                }
            }, 0, 10, TimeUnit.MILLISECONDS);
            assertTrue(threeTicks.await(5, TimeUnit.SECONDS));
            assertTrue(periodic.cancel(false));
            assertFalse(overlapDetected.get());
            int countAfterCancel = ticks.get();
            Thread.sleep(60);
            assertTrue(ticks.get() <= countAfterCancel + 1);

            AtomicInteger failingRuns = new AtomicInteger();
            ScheduledFuture<?> failing = scheduler.scheduleAtFixedRate(() -> {
                failingRuns.incrementAndGet();
                throw new IllegalStateException("stop-periodic");
            }, 0, 10, TimeUnit.MILLISECONDS);
            ExecutionException error = assertThrows(ExecutionException.class,
                    () -> failing.get(5, TimeUnit.SECONDS));
            assertEquals("stop-periodic", error.getCause().getMessage());
            Thread.sleep(50);
            assertEquals(1, failingRuns.get());
            assertFalse(unfiredRan.get());
        } finally {
            scheduler.shutdownNow();
            assertTrue(scheduler.awaitTermination(5, TimeUnit.SECONDS));
        }
    }

    @Test
    @Timeout(20)
    void cancelFalseOnInFlightTaskStillInterruptsAndAwaitsOnShutdownNow() throws Exception {
        for (boolean periodic : new boolean[]{false, true}) {
            CoordinationScheduler scheduler = new CoordinationScheduler("test-coord-cancel-shutdown");
            CountDownLatch entered = new CountDownLatch(1);
            CountDownLatch interrupted = new CountDownLatch(1);
            CountDownLatch allowExit = new CountDownLatch(1);
            AtomicBoolean callbackExited = new AtomicBoolean();
            AtomicReference<Thread> runner = new AtomicReference<>();
            try {
                Runnable body = () -> {
                    runner.set(Thread.currentThread());
                    entered.countDown();
                    try {
                        new CountDownLatch(1).await();
                    } catch (InterruptedException caught) {
                        interrupted.countDown();
                        try {
                            allowExit.await(5, TimeUnit.SECONDS);
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                        }
                    } finally {
                        callbackExited.set(true);
                    }
                };
                ScheduledFuture<?> future = periodic
                        ? scheduler.scheduleWithFixedDelay(body, 0, 50, TimeUnit.MILLISECONDS)
                        : scheduler.schedule(body, 0, TimeUnit.MILLISECONDS);
                assertTrue(entered.await(5, TimeUnit.SECONDS), "callback did not enter");
                assertTrue(future.cancel(false), "cancel(false) must cancel in-flight future");
                assertFalse(future.cancel(true), "subsequent cancel must return false");
                scheduler.shutdownNow();
                assertTrue(interrupted.await(5, TimeUnit.SECONDS),
                        "shutdownNow must interrupt in-flight task even after cancel(false)");
                assertFalse(scheduler.awaitTermination(50, TimeUnit.MILLISECONDS),
                        "awaitTermination must wait until cancelled-in-flight callback exits");
                allowExit.countDown();
                assertTrue(scheduler.awaitTermination(5, TimeUnit.SECONDS));
                assertTrue(callbackExited.get(), "callback body must have finished before termination");
                runner.get().join(TimeUnit.SECONDS.toMillis(5));
                assertFalse(runner.get().isAlive(), "callback thread must terminate");
            } finally {
                allowExit.countDown();
                scheduler.shutdownNow();
                scheduler.awaitTermination(5, TimeUnit.SECONDS);
            }
        }
    }

    @Test
    @Timeout(30)
    void cancelTrueNeverInterruptsWhileReturningFalseAcrossTenThousandIterations() throws Exception {
        CoordinationScheduler scheduler = new CoordinationScheduler("test-coord-cancel-race");
        try {
            assertNoCancelTrueInconsistency(scheduler, false, 10_000);
            assertNoCancelTrueInconsistency(scheduler, true, 1_000);
        } finally {
            scheduler.shutdownNow();
            assertTrue(scheduler.awaitTermination(5, TimeUnit.SECONDS));
        }
    }

    private static void assertNoCancelTrueInconsistency(
            CoordinationScheduler scheduler, boolean periodic, int iterations) throws Exception {
        for (int index = 0; index < iterations; index++) {
            CountDownLatch started = new CountDownLatch(1);
            CountDownLatch exited = new CountDownLatch(1);
            AtomicBoolean interrupted = new AtomicBoolean();
            Runnable body = () -> {
                started.countDown();
                try {
                    Thread.sleep(60_000);
                } catch (InterruptedException caught) {
                    interrupted.set(true);
                    Thread.currentThread().interrupt();
                } finally {
                    exited.countDown();
                }
            };
            ScheduledFuture<?> future = periodic
                    ? scheduler.scheduleWithFixedDelay(body, 0, 50, TimeUnit.MILLISECONDS)
                    : scheduler.schedule(body, 0, TimeUnit.MILLISECONDS);
            assertTrue(started.await(5, TimeUnit.SECONDS));
            boolean cancelled = future.cancel(true);
            assertTrue(exited.await(5, TimeUnit.SECONDS));
            assertTrue(cancelled, "cancel(true) must return true when interrupting iteration " + index);
            assertTrue(interrupted.get(), "in-flight task must receive interrupt on iteration " + index);
            assertTrue(future.isCancelled());
            assertThrows(CancellationException.class, () -> future.get(1, TimeUnit.SECONDS));
        }
    }

    @Test
    @Timeout(30)
    void cancelTrueRacesNaturalCompletionAndStartupWindowConsistently() throws Exception {
        CoordinationScheduler scheduler = new CoordinationScheduler("test-coord-cancel-both-directions");
        try {
            // Phase 1: race cancel(true) against prompt natural completion without a started gate
            // so both cancel==false (completion won) and cancel==true (cancel won) occur and are verified.
            int completionWins = 0;
            int cancelWins = 0;
            for (int index = 0; index < 2_000; index++) {
                int id = index;
                AtomicBoolean entered = new AtomicBoolean();
                AtomicBoolean completed = new AtomicBoolean();
                AtomicBoolean interrupted = new AtomicBoolean();
                CountDownLatch exited = new CountDownLatch(1);
                ScheduledFuture<String> future = scheduler.schedule(() -> {
                    entered.set(true);
                    try {
                        if (Thread.currentThread().isInterrupted()) {
                            interrupted.set(true);
                        }
                        completed.set(true);
                        return "ok-" + id;
                    } finally {
                        exited.countDown();
                    }
                }, 0, TimeUnit.MILLISECONDS);
                long jitterNanos = (index % 16) * 20_000L;
                if (jitterNanos > 0L) {
                    spinWaitNanos(jitterNanos);
                }
                boolean cancelled = future.cancel(true);
                if (!cancelled) {
                    completionWins++;
                    assertFalse(future.isCancelled(), "losing cancel must not mark future cancelled");
                    assertEquals("ok-" + id, future.get(5, TimeUnit.SECONDS));
                    assertTrue(exited.await(5, TimeUnit.SECONDS));
                    assertTrue(entered.get(), "losing cancel implies callback ran");
                    assertTrue(completed.get(), "losing cancel implies callback completed");
                    assertFalse(interrupted.get(), "losing cancel must never interrupt running callback");
                } else {
                    cancelWins++;
                    assertTrue(future.isCancelled());
                    assertThrows(CancellationException.class, () -> future.get(1, TimeUnit.SECONDS));
                    if (entered.get()) {
                        assertTrue(exited.await(5, TimeUnit.SECONDS));
                    }
                }
            }
            assertTrue(completionWins > 0, "expected at least one natural completion win in race");
            assertTrue(cancelWins > 0, "expected at least one cancel win in race");

            // Phase 2: race cancel(true) across the dispatch -> runningThread-capture startup window
            // with a blocking body (no started gate): every callback that enters sleep must observe
            // the interrupt and exit promptly rather than stranding for 5s.
            AtomicInteger activeBlocking = new AtomicInteger();
            AtomicInteger enteredBlocking = new AtomicInteger();
            AtomicInteger interruptedBlocking = new AtomicInteger();
            AtomicInteger completedWithoutInterrupt = new AtomicInteger();
            for (int index = 0; index < 1_000; index++) {
                ScheduledFuture<Void> future = scheduler.schedule(() -> {
                    activeBlocking.incrementAndGet();
                    enteredBlocking.incrementAndGet();
                    try {
                        Thread.sleep(5_000);
                        completedWithoutInterrupt.incrementAndGet();
                    } catch (InterruptedException caught) {
                        interruptedBlocking.incrementAndGet();
                        Thread.currentThread().interrupt();
                    } finally {
                        activeBlocking.decrementAndGet();
                    }
                    return null;
                }, 0, TimeUnit.MILLISECONDS);
                long jitterNanos = (index % 8) * 15_000L;
                if (jitterNanos > 0L) {
                    spinWaitNanos(jitterNanos);
                }
                boolean cancelled = future.cancel(true);
                assertTrue(cancelled, "cancel(true) must win before 5s sleep completes on iteration " + index);
                assertTrue(future.isCancelled());
                assertThrows(CancellationException.class, () -> future.get(1, TimeUnit.SECONDS));
            }
            await().atMost(Duration.ofSeconds(2)).until(() -> activeBlocking.get() == 0);
            assertEquals(0, completedWithoutInterrupt.get(),
                    "blocking callback must never finish without interrupt after cancel(true)");
            assertEquals(enteredBlocking.get(), interruptedBlocking.get(),
                    "every callback that entered during startup window must observe interrupt");
        } finally {
            scheduler.shutdownNow();
            assertTrue(scheduler.awaitTermination(5, TimeUnit.SECONDS));
        }
    }

    // Avoid LockSupport.parkNanos for sub-millisecond jitter: Windows rounds short parks up to
    // the ~15.6 ms system clock tick, pushing 2,750 jittered iterations past the 30s timeout.
    private static void spinWaitNanos(long durationNanos) {
        long deadline = System.nanoTime() + durationNanos;
        while (System.nanoTime() - deadline < 0L) {
            Thread.onSpinWait();
        }
    }

    @Test
    @Timeout(15)
    void fixedDelayDoesNotOverlapWhileCallbackBlocksAcrossMultiplePeriods() throws Exception {
        CoordinationScheduler scheduler = new CoordinationScheduler("test-coord-fixed-delay-slow");
        CountDownLatch firstEntered = new CountDownLatch(1);
        CountDownLatch releaseFirst = new CountDownLatch(1);
        CountDownLatch resumedThreeTicks = new CountDownLatch(3);
        AtomicInteger entries = new AtomicInteger();
        AtomicBoolean active = new AtomicBoolean();
        AtomicBoolean overlapDetected = new AtomicBoolean();
        try {
            ScheduledFuture<?> periodic = scheduler.scheduleWithFixedDelay(() -> {
                if (!active.compareAndSet(false, true)) {
                    overlapDetected.set(true);
                }
                try {
                    int count = entries.incrementAndGet();
                    if (count == 1) {
                        firstEntered.countDown();
                        try {
                            releaseFirst.await(5, TimeUnit.SECONDS);
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                        }
                    }
                    resumedThreeTicks.countDown();
                } finally {
                    active.set(false);
                }
            }, 0, 10, TimeUnit.MILLISECONDS);

            assertTrue(firstEntered.await(5, TimeUnit.SECONDS), "first fixed-delay tick did not enter");
            // Hold the first callback across ~20 periods (200ms vs 10ms delay): reschedule must wait
            // until command.run() finishes, so entry count must remain strictly 1.
            Thread.sleep(200);
            assertEquals(1, entries.get(), "fixed-delay re-entered before first callback returned");
            assertFalse(overlapDetected.get(), "concurrent overlap detected in fixed-delay task");

            releaseFirst.countDown();
            assertTrue(resumedThreeTicks.await(5, TimeUnit.SECONDS),
                    "fixed-delay did not resume scheduling after slow callback finished");
            assertTrue(periodic.cancel(false));
            assertFalse(overlapDetected.get());
            int countAfterCancel = entries.get();
            Thread.sleep(60);
            assertTrue(entries.get() <= countAfterCancel + 1);
        } finally {
            releaseFirst.countDown();
            scheduler.shutdownNow();
            assertTrue(scheduler.awaitTermination(5, TimeUnit.SECONDS));
        }
    }

    @Test
    @Timeout(30)
    void dispatchedOneShotTasksDoNotStartAfterShutdownNowReturns(@TempDir Path tempDir) throws Exception {
        String javaBin = Path.of(System.getProperty("java.home"), "bin", "java").toString();
        Path outputFile = tempDir.resolve("dispatched-shutdown-probe.log");
        Process process = new ProcessBuilder(
                javaBin,
                "-Djdk.virtualThreadScheduler.parallelism=1",
                "-Djdk.virtualThreadScheduler.maxPoolSize=1",
                "-cp", System.getProperty("java.class.path"),
                DispatchedAfterShutdownProbe.class.getName())
                .redirectErrorStream(true)
                .redirectOutput(outputFile.toFile())
                .start();
        boolean finished;
        try {
            finished = process.waitFor(20, TimeUnit.SECONDS);
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly();
                process.waitFor(5, TimeUnit.SECONDS);
            }
        }
        String output = Files.exists(outputFile)
                ? Files.readString(outputFile, StandardCharsets.UTF_8) : "";
        assertTrue(finished, "probe JVM timed out:\n" + output);
        assertEquals(0, process.exitValue(), "dispatched tasks started after shutdownNow:\n" + output);
        assertTrue(output.contains("DISPATCHED_SHUTDOWN_OK"), "unexpected probe output:\n" + output);
    }

    public static final class DispatchedAfterShutdownProbe {
        public static void main(String[] args) throws Exception {
            // Control arm: unshut scheduler runs a zero-delay one-shot callback normally under parallelism=1.
            CoordinationScheduler control = new CoordinationScheduler("test-coord-ctrl");
            try {
                String value = control.schedule(() -> "control-ok", 0, TimeUnit.MILLISECONDS)
                        .get(5, TimeUnit.SECONDS);
                if (!"control-ok".equals(value)) {
                    throw new AssertionError("control arm returned: " + value);
                }
            } finally {
                control.shutdownNow();
                control.awaitTermination(5, TimeUnit.SECONDS);
            }

            CoordinationScheduler scheduler = new CoordinationScheduler("test-coord-dispatched-shutdown");
            Field timerField = CoordinationScheduler.class.getDeclaredField("timer");
            timerField.setAccessible(true);
            ScheduledThreadPoolExecutor timer = (ScheduledThreadPoolExecutor) timerField.get(scheduler);

            Object pinLock = new Object();
            CountDownLatch pinnedEntered = new CountDownLatch(1);
            CountDownLatch releasePin = new CountDownLatch(1);
            AtomicInteger startedAfterShutdown = new AtomicInteger();
            AtomicInteger submittedStartedAfterShutdown = new AtomicInteger();
            int batch = 10;
            List<ScheduledFuture<String>> scheduledFutures = new ArrayList<>(batch);
            List<Future<String>> submittedFutures = new ArrayList<>(2);
            try {
                // Pin the sole virtual-thread carrier inside synchronized until after shutdownNow() returns.
                scheduler.schedule(() -> {
                    synchronized (pinLock) {
                        pinnedEntered.countDown();
                        boolean waiting = true;
                        while (waiting) {
                            try {
                                releasePin.await(15, TimeUnit.SECONDS);
                                waiting = false;
                            } catch (InterruptedException ignored) {
                                // Remain pinned until released after shutdownNow().
                            }
                        }
                    }
                }, 0, TimeUnit.MILLISECONDS);
                if (!pinnedEntered.await(5, TimeUnit.SECONDS)) {
                    throw new AssertionError("pinning callback did not enter");
                }

                for (int i = 0; i < batch; i++) {
                    int id = i;
                    scheduledFutures.add(scheduler.schedule(() -> {
                        startedAfterShutdown.incrementAndGet();
                        return "ok-" + id;
                    }, 0, TimeUnit.MILLISECONDS));
                }
                for (int i = 0; i < 2; i++) {
                    int id = i;
                    submittedFutures.add(scheduler.submit(() -> {
                        submittedStartedAfterShutdown.incrementAndGet();
                        return "sub-" + id;
                    }));
                }

                // Drain timer thread to guarantee all 10 scheduled tasks have been dispatched to workers.
                CountDownLatch timerDrained = new CountDownLatch(1);
                timer.schedule(timerDrained::countDown, 10, TimeUnit.MILLISECONDS);
                if (!timerDrained.await(5, TimeUnit.SECONDS)) {
                    throw new AssertionError("timer barrier did not fire");
                }

                scheduler.shutdownNow();

                int cancelledBeforeRelease = 0;
                for (ScheduledFuture<String> future : scheduledFutures) {
                    if (future.isCancelled()) {
                        cancelledBeforeRelease++;
                    }
                }
                if (cancelledBeforeRelease != batch) {
                    throw new AssertionError("expected " + batch
                            + " scheduled futures cancelled immediately on shutdownNow, got "
                            + cancelledBeforeRelease);
                }

                releasePin.countDown();
                if (!scheduler.awaitTermination(5, TimeUnit.SECONDS)) {
                    throw new AssertionError("scheduler did not terminate");
                }

                if (startedAfterShutdown.get() != 0) {
                    throw new AssertionError("scheduled callbacks started after shutdownNow: "
                            + startedAfterShutdown.get());
                }
                if (submittedStartedAfterShutdown.get() != 0) {
                    throw new AssertionError("submitted callbacks started after shutdownNow: "
                            + submittedStartedAfterShutdown.get());
                }
                for (ScheduledFuture<String> future : scheduledFutures) {
                    try {
                        future.get(1, TimeUnit.SECONDS);
                        throw new AssertionError("scheduled future should have been cancelled");
                    } catch (CancellationException expected) {
                        // expected
                    }
                }
                for (Future<String> future : submittedFutures) {
                    try {
                        future.get(1, TimeUnit.SECONDS);
                        throw new AssertionError("submitted future should have been cancelled");
                    } catch (CancellationException expected) {
                        // expected
                    }
                }
                System.out.println("DISPATCHED_SHUTDOWN_OK scheduledStarted=0 submittedStarted=0 cancelled="
                        + cancelledBeforeRelease);
            } finally {
                releasePin.countDown();
                scheduler.shutdownNow();
                scheduler.awaitTermination(5, TimeUnit.SECONDS);
            }
        }
    }

    @Test
    @Timeout(20)
    void slowTenantReconcileCallbackDoesNotBlockAnotherTenantInRuntimeBrokerService() throws Exception {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:coord_iso_" + UUID.randomUUID().toString().replace("-", "")
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(dataSource);
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(
                dataSource, new AesGcmSecretProtector("test", new byte[32]));
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(dataSource);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(dataSource);

        RuntimeScope scopeA = new RuntimeScope("tenant-a", "ws-a", "1", "/workspace/a",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        RuntimeScope scopeB = new RuntimeScope("tenant-b", "ws-b", "1", "/workspace/b",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");

        CountDownLatch slowCallbackEntered = new CountDownLatch(1);
        CountDownLatch releaseSlowCallback = new CountDownLatch(1);
        AtomicBoolean slowRanOnCoordinationVirtualThread = new AtomicBoolean();
        AtomicInteger tenantAAttempts = new AtomicInteger();
        AtomicInteger tenantBAttempts = new AtomicInteger();

        RuntimeProvisioner provisioner = new RuntimeProvisioner() {
            @Override
            public String kind() {
                return "local-process";
            }

            @Override
            public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
                return handle != null;
            }

            @Override
            public CompletionStage<RuntimeResourceHandle> ensureResource(
                    RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                    RuntimeResourceHandle knownHandle) {
                return CompletableFuture.completedFuture(new RuntimeResourceHandle(
                        kind(), 1, Map.of("provider", kind(), "tenant", request.getScope().getTenantId())));
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                throw new AssertionError("Seeded provision expected");
            }

            @Override
            public CompletionStage<RuntimeLease> provision(
                    RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                return CompletableFuture.completedFuture(new RuntimeLease(
                        seed.getProvisionalRuntimeId(),
                        URI.create("http://127.0.0.1:4190"),
                        seed.getToken(), seed.getLeaseId(), seed.getEpoch()));
            }

            @Override
            public CompletionStage<RuntimeObservation> reconcile(
                    RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                    RuntimeResourceHandle handle, RuntimeLease lastLease) {
                if ("tenant-a".equals(request.getScope().getTenantId())) {
                    int attempt = tenantAAttempts.incrementAndGet();
                    if (attempt == 1) {
                        return CompletableFuture.completedFuture(RuntimeObservation.unknown(handle));
                    }
                    slowRanOnCoordinationVirtualThread.set(
                            Thread.currentThread().isVirtual()
                                    && Thread.currentThread().getName()
                                            .startsWith("qwen-runtime-broker-coordination-"));
                    slowCallbackEntered.countDown();
                    try {
                        releaseSlowCallback.await(10, TimeUnit.SECONDS);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                    return CompletableFuture.completedFuture(RuntimeObservation.ready(
                            handle, lastLease.getEndpoint(), lastLease.getRuntimeInstanceId(),
                            lastLease.getLeaseId(), lastLease.getEpoch()));
                }
                int attempt = tenantBAttempts.incrementAndGet();
                if (attempt == 1) {
                    return CompletableFuture.completedFuture(RuntimeObservation.unknown(handle));
                }
                return CompletableFuture.completedFuture(RuntimeObservation.ready(
                        handle, lastLease.getEndpoint(), lastLease.getRuntimeInstanceId(),
                        lastLease.getLeaseId(), lastLease.getEpoch()));
            }

            @Override
            public CompletionStage<Void> confirm(RuntimeProvisionRequest request, RuntimeLease lease) {
                return CompletableFuture.completedFuture(null);
            }

            @Override
            public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
                return CompletableFuture.completedFuture(null);
            }
        };

        RuntimeTransport transport = new RuntimeTransport() {
            @Override
            public CompletionStage<RuntimeAttestation> attest(
                    RuntimeLease lease, RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                return CompletableFuture.completedFuture(new RuntimeAttestation(
                        lease.getRuntimeInstanceId(), seed.getGatewayIncarnation(),
                        lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                        seed.getProvisionRequestId(), request.getStorageId()));
            }

            @Override
            public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
                return CompletableFuture.completedFuture(null);
            }

            @Override
            public CompletionStage<Object> control(
                    RuntimeLease lease, RuntimeSession session, Map<String, Object> operation) {
                return CompletableFuture.completedFuture(Map.of());
            }

            @Override
            public CompletionStage<Map<String, Object>> execute(
                    RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
                return CompletableFuture.completedFuture(Map.of("executionStatus", "success"));
            }

            @Override
            public CompletionStage<Map<String, Object>> cancel(
                    RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
                return CompletableFuture.completedFuture(Map.of("state", "settled",
                        "result", Map.of("executionStatus", "cancelled")));
            }

            @Override
            public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
                return CompletableFuture.completedFuture(true);
            }
        };

        try (RuntimeBrokerService initial = new RuntimeBrokerService(
                harnessId -> CompletableFuture.completedFuture(
                        "harness-a".equals(harnessId) ? scopeA : scopeB),
                provisioner, transport, bindings, sessions, executions,
                "broker-initial", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            initial.warm("harness-a").toCompletableFuture().get(5, TimeUnit.SECONDS);
            initial.warm("harness-b").toCompletableFuture().get(5, TimeUnit.SECONDS);
        }

        try (RuntimeBrokerService restarted = new RuntimeBrokerService(
                harnessId -> CompletableFuture.completedFuture(
                        "harness-a".equals(harnessId) ? scopeA : scopeB),
                provisioner, transport, bindings, sessions, executions,
                "broker-restarted", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            // Restarted broker adopts both saved bindings through reconcileLoop, which schedules retries on scheduler.
            CompletableFuture<RuntimeBindingRecord> recoverA = restarted.warm("harness-a").toCompletableFuture();
            assertTrue(slowCallbackEntered.await(5, TimeUnit.SECONDS),
                    "tenant-a retry callback never entered coordination scheduler");

            CompletableFuture<RuntimeBindingRecord> recoverB = restarted.warm("harness-b").toCompletableFuture();
            RuntimeBindingRecord recoveredB = recoverB.get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.READY, recoveredB.getState());
            assertEquals(1, releaseSlowCallback.getCount(),
                    "tenant-a coordination callback must still be blocked when tenant-b finishes");
            assertTrue(slowRanOnCoordinationVirtualThread.get());

            releaseSlowCallback.countDown();
            RuntimeBindingRecord recoveredA = recoverA.get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.READY, recoveredA.getState());
        } finally {
            releaseSlowCallback.countDown();
        }
    }
}
