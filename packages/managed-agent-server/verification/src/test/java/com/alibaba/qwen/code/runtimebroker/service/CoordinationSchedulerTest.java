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

import java.net.URI;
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
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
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
