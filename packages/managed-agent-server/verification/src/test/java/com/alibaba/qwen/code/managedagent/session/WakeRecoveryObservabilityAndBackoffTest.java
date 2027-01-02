package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapacityFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessGenerationFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessMutationUnknownFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessProtocolFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessSessionRefusedFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessTransportFailure;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.PendingPage;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.WakeCursor;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.core.JsonParseException;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;

import java.io.IOException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anySet;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doNothing;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class WakeRecoveryObservabilityAndBackoffTest {
    @Test
    void transientCapacityRefusalTriggersCooldownHaltsClaimsAndResumesOnExpiry() {
        WakeRecoveryStore store = mock(WakeRecoveryStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        ChildResultRelayStore records = mock(ChildResultRelayStore.class);
        when(harness.isAvailable()).thenReturn(true);

        Candidate s1 = stampedCandidate("t1", "s1");
        Candidate s2 = stampedCandidate("t1", "s2");
        Candidate s3 = stampedCandidate("t1", "s3");
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any()))
                .thenReturn(new PendingPage(List.of(s1, s2, s3), new WakeCursor(true, 100L, "t1", "s3")))
                .thenReturn(new PendingPage(List.of(s2, s3), null));
        when(store.claim(any(), anyLong())).thenReturn(true);
        doThrow(new ManagedAgentException(503, "harness_pool_unavailable", "No compatible Harness owner is available"))
                .when(harness).recoverForWake("t1", "s1");

        ManagedAgentProperties properties = properties(4, 16, 4, 2, Duration.ofSeconds(30));
        MutableClock clock = new MutableClock(100_000L);
        List<String> outcomes = new CopyOnWriteArrayList<>();
        WakeRecovery wake = new WakeRecovery(store, harness, records, properties, Runnable::run, 0, clock);
        wake.configureMetrics(recordingMetrics(outcomes));

        wake.scan();

        verify(store, times(1)).findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any());
        verify(store).claim(s1, 30_000L);
        verify(store, never()).claim(eq(s2), anyLong());
        verify(store, never()).claim(eq(s3), anyLong());
        verify(harness).recoverForWake("t1", "s1");
        verify(harness, never()).recoverForWake("t1", "s2");
        verify(harness, never()).recoverForWake("t1", "s3");
        assertThat(outcomes).containsExactly("wake:deferred", "wake:capacity_backoff", "wake:capacity_backoff");

        // Still inside the 5s cap (min(30s, 5s)): scan skips SQL and claiming completely.
        clock.advanceMillis(4_999L);
        wake.scan();

        verify(store, times(1)).findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any());
        verify(store, times(1)).suspectBoots();
        assertThat(count(outcomes, "wake:capacity_backoff")).isEqualTo(3);

        // Exact cooldown expiry resumes probing and recovers remaining candidates.
        clock.advanceMillis(1L);
        wake.scan();

        verify(store, times(2)).findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any());
        verify(store).claim(s2, 30_000L);
        verify(store).claim(s3, 30_000L);
        verify(harness).recoverForWake("t1", "s2");
        verify(harness).recoverForWake("t1", "s3");
        assertThat(count(outcomes, "wake:capacity_backoff")).isEqualTo(3);
        assertThat(count(outcomes, "wake:ok")).isEqualTo(2);
    }

    @Test
    void queuedWorkerSkipsClaimWhileCapacityBackoffIsArmed() {
        WakeRecoveryStore store = mock(WakeRecoveryStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        ChildResultRelayStore records = mock(ChildResultRelayStore.class);
        when(harness.isAvailable()).thenReturn(true);

        Candidate s1 = stampedCandidate("t1", "s1");
        Candidate s2 = stampedCandidate("t2", "s2");
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any()))
                .thenReturn(new PendingPage(List.of(s1, s2), null));
        when(store.claim(any(), anyLong())).thenReturn(true);
        doThrow(new ManagedAgentException(503, "harness_pool_unavailable", "No owner"))
                .when(harness).recoverForWake("t1", "s1");

        ManagedAgentProperties properties = properties(4, 16, 4, 1, Duration.ofSeconds(30));
        MutableClock clock = new MutableClock(300_000L);
        List<String> outcomes = new CopyOnWriteArrayList<>();
        CopyOnWriteArrayList<Runnable> queued = new CopyOnWriteArrayList<>();
        WakeRecovery wake = new WakeRecovery(store, harness, records, properties,
                task -> queued.add(task), 0, clock);
        wake.configureMetrics(recordingMetrics(outcomes));

        wake.scan();
        assertThat(queued).hasSize(2);
        queued.get(0).run();
        assertThat(outcomes).contains("wake:capacity_backoff");

        queued.get(1).run();
        verify(store, never()).claim(eq(s2), anyLong());
        verify(harness, never()).recoverForWake("t2", "s2");
    }

    @Test
    void capacityBackoffDurationClampsToShorterClaimRetryDelay() {
        WakeRecoveryStore store = mock(WakeRecoveryStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        ChildResultRelayStore records = mock(ChildResultRelayStore.class);
        when(harness.isAvailable()).thenReturn(true);

        Candidate s1 = stampedCandidate("t1", "s1");
        Candidate s2 = stampedCandidate("t1", "s2");
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any()))
                .thenReturn(new PendingPage(List.of(s1), null))
                .thenReturn(new PendingPage(List.of(s2), null));
        when(store.claim(any(), anyLong())).thenReturn(true);
        doThrow(new ManagedAgentException(429, "rate_limited", "Too many requests"))
                .when(harness).recoverForWake("t1", "s1");

        ManagedAgentProperties properties = properties(2, 8, 4, 1, Duration.ofSeconds(2));
        MutableClock clock = new MutableClock(50_000L);
        WakeRecovery wake = new WakeRecovery(store, harness, records, properties, Runnable::run, 0, clock);

        wake.scan();
        clock.advanceMillis(1_999L);
        wake.scan();
        verify(store, times(1)).findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any());

        clock.advanceMillis(1L);
        wake.scan();
        verify(store, times(2)).findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any());
        verify(harness).recoverForWake("t1", "s2");
    }

    @Test
    void singleSuccessfulWorkerImmediatelyClearsCapacityBackoff() throws Exception {
        WakeRecoveryStore store = mock(WakeRecoveryStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        ChildResultRelayStore records = mock(ChildResultRelayStore.class);
        when(harness.isAvailable()).thenReturn(true);

        Candidate s1 = stampedCandidate("t1", "s1");
        Candidate s2 = stampedCandidate("t1", "s2");
        Candidate s3 = stampedCandidate("t1", "s3");
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any()))
                .thenReturn(new PendingPage(List.of(s1, s2), null))
                .thenReturn(new PendingPage(List.of(s3), null));
        when(store.claim(any(), anyLong())).thenReturn(true);

        CountDownLatch bothEntered = new CountDownLatch(2);
        CountDownLatch releaseS2 = new CountDownLatch(1);
        CountDownLatch backoffRecorded = new CountDownLatch(1);
        CountDownLatch okRecorded = new CountDownLatch(1);
        CountDownLatch s3Recovered = new CountDownLatch(1);

        doAnswer(inv -> {
            String sid = inv.getArgument(1);
            if ("s1".equals(sid)) {
                bothEntered.countDown();
                assertThat(bothEntered.await(5, TimeUnit.SECONDS)).isTrue();
                throw new RuntimeBrokerException(503, "runtime_external_capacity", "Exhausted", true);
            }
            if ("s2".equals(sid)) {
                bothEntered.countDown();
                assertThat(releaseS2.await(5, TimeUnit.SECONDS)).isTrue();
                return null;
            }
            if ("s3".equals(sid)) {
                s3Recovered.countDown();
            }
            return null;
        }).when(harness).recoverForWake(anyString(), anyString());

        ManagedAgentProperties properties = properties(3, 4, 4, 1, Duration.ofSeconds(30));
        MutableClock clock = new MutableClock(200_000L);
        List<String> outcomes = new CopyOnWriteArrayList<>();
        ThreadPoolExecutor pool = new ThreadPoolExecutor(
                2, 2, 0L, TimeUnit.MILLISECONDS, new LinkedBlockingQueue<>(4));
        try {
            WakeRecovery wake = new WakeRecovery(store, harness, records, properties, pool, 0, clock);
            wake.configureMetrics(new ManagedMetrics() {
                @Override
                public void recordRecovery(String kind, String outcome) {
                    outcomes.add(kind + ":" + outcome);
                    if ("wake".equals(kind) && "capacity_backoff".equals(outcome)) {
                        backoffRecorded.countDown();
                    }
                    if ("wake".equals(kind) && "ok".equals(outcome)) {
                        okRecorded.countDown();
                    }
                }
            });

            wake.scan();
            assertThat(backoffRecorded.await(5, TimeUnit.SECONDS)).isTrue();

            // Cooldown is active while s2 is still blocked: next scan skips SQL via capacity_backoff.
            wake.scan();
            verify(store, times(1)).findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any());
            assertThat(count(outcomes, "wake:capacity_backoff")).isEqualTo(2);
            assertThat(outcomes).doesNotContain("wake:backpressure");

            // Completing s2 clears cooldown immediately with zero clock advancement.
            releaseS2.countDown();
            assertThat(okRecorded.await(5, TimeUnit.SECONDS)).isTrue();

            wake.scan();
            assertThat(s3Recovered.await(5, TimeUnit.SECONDS)).isTrue();
            verify(store, times(2)).findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any());
        } finally {
            releaseS2.countDown();
            pool.shutdownNow();
        }
    }

    @ParameterizedTest
    @MethodSource("capacityRejections")
    void capacityRejectionClassifierAcceptsTransientOverloadShapes(RuntimeException error) {
        assertThat(WakeRecovery.isCapacityRejection(error)).isTrue();
    }

    static Stream<RuntimeException> capacityRejections() {
        return Stream.of(
                new ManagedAgentException(503, "harness_pool_unavailable", "No owner"),
                new ManagedAgentException(429, "rate_limited", "Too many requests"),
                new RuntimeBrokerException(503, "runtime_external_capacity", "At capacity", true),
                new RuntimeBrokerException(429, "rate_limited", "Rate limited", true),
                new HarnessCapacityFailure("DaemonClient capacity is exhausted", null),
                new HarnessTransportFailure("Hosted Harness HTTP executor is saturated", new IOException("rejected")),
                new HarnessTransportFailure("Hosted Harness answered a pre-contract 404 (still starting)", null),
                new HarnessGenerationFailure("Hosted Harness generation moved", null, "boot-1", "boot-2",
                        "generation_changed"),
                new HarnessHttpFailure("Service unavailable", null, 503, "", Map.of()),
                new HarnessHttpFailure("Service unavailable no body", null, 503, null, Map.of()),
                new HarnessHttpFailure("Too many requests", null, 429, "", Map.of()),
                new HarnessHttpFailure("Busy", null, 409, "{\"code\":\"hosted_session_open_busy\"}",
                        Map.of("code", "hosted_session_open_busy")),
                new HarnessHttpFailure("Busy raw body", null, 409, "{\"code\":\"hosted_session_open_busy\"}", Map.of()),
                new HarnessHttpFailure("Quiescing", null, 409, "{\"code\":\"hosted_harness_quiescing\"}",
                        Map.of("code", "hosted_harness_quiescing")),
                new HarnessHttpFailure("Tenant guard contended", null, 503,
                        "{\"code\":\"managed_session_open_failed\",\"reason\":\"tenant_guard_contended\"}",
                        Map.of("code", "managed_session_open_failed", "reason", "tenant_guard_contended")),
                new HarnessMutationUnknownFailure("outcome unknown",
                        new HarnessHttpFailure("503", null, 503, "", Map.of()), "POST /session/:id/load"),
                new HarnessMutationUnknownFailure("outcome unknown",
                        new IOException("Connection reset"), "POST /session/:id/load"),
                new HarnessMutationUnknownFailure("outcome unknown",
                        new HarnessTransportFailure("still starting", null), "POST /session/:id/load"),
                new CompletionException(new HarnessTransportFailure("generation read failed", null)),
                new HarnessSessionRefusedFailure("Draining", null, 503, "daemon_draining"),
                new HarnessSessionRefusedFailure("Throttled", null, 429, "rate_limited"),
                new HarnessSessionRefusedFailure("Cold open full", null, 409, "hosted_session_open_busy"),
                new HarnessSessionRefusedFailure("Quiescing", null, 409, "hosted_harness_quiescing"),
                new HarnessSessionRefusedFailure("Tenant guard contended", null, 503,
                        "managed_session_open_failed", "tenant_guard_contended"));
    }

    @ParameterizedTest
    @MethodSource("nonCapacityErrors")
    void nonCapacityErrorsDoNotTriggerGlobalBackoff(RuntimeException error) {
        assertThat(WakeRecovery.isCapacityRejection(error)).isFalse();

        WakeRecoveryStore store = mock(WakeRecoveryStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        ChildResultRelayStore records = mock(ChildResultRelayStore.class);
        when(harness.isAvailable()).thenReturn(true);

        Candidate s1 = stampedCandidate("t1", "s1");
        Candidate s2 = stampedCandidate("t1", "s2");
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any()))
                .thenReturn(new PendingPage(List.of(s1, s2), null));
        when(store.claim(any(), anyLong())).thenReturn(true);
        doThrow(error).when(harness).recoverForWake("t1", "s1");
        doNothing().when(harness).recoverForWake("t1", "s2");

        ManagedAgentProperties properties = properties(4, 16, 4, 1, Duration.ofSeconds(30));
        List<String> outcomes = new CopyOnWriteArrayList<>();
        WakeRecovery wake = new WakeRecovery(store, harness, records, properties, Runnable::run, 0,
                new MutableClock(10_000L));
        wake.configureMetrics(recordingMetrics(outcomes));

        wake.scan();

        verify(harness).recoverForWake("t1", "s1");
        verify(harness).recoverForWake("t1", "s2");
        assertThat(outcomes).containsExactly("wake:deferred", "wake:ok");
    }

    static Stream<RuntimeException> nonCapacityErrors() {
        return Stream.of(
                new ManagedAgentException(400, "invalid_request", "Bad request"),
                new ManagedAgentException(404, "session_not_found", "Not found"),
                new ManagedAgentException(409, "session_conflict", "Conflict"),
                new ManagedAgentException(500, "internal_error", "Internal error"),
                new HarnessClaimWait(100L),
                new RuntimeBrokerException(503, "runtime_provision_failed", "Permanent", false),
                new RuntimeBrokerException(409, "workspace_busy", "Single workspace busy", true),
                new HarnessProtocolFailure("invalid JSON", new IOException("bad json")),
                new HarnessProtocolFailure("invalid JSON", new JsonParseException("bad json")),
                new HarnessMutationUnknownFailure("outcome unknown",
                        new HarnessProtocolFailure("invalid JSON", new IOException("bad json")),
                        "POST /session/:id/load"),
                new HarnessMutationUnknownFailure("outcome unknown",
                        new JsonParseException("bad json"), "POST /session/:id/load"),
                new HarnessHttpFailure("Bad request", null, 400, "", Map.of()),
                new HarnessHttpFailure("Not found", null, 404, "", Map.of()),
                new HarnessHttpFailure("No body conflict", null, 409, null, Map.of()),
                new HarnessHttpFailure("Closing", null, 409, "{\"code\":\"hosted_session_closing\"}",
                        Map.of("code", "hosted_session_closing")),
                new HarnessHttpFailure("Writer conflict", null, 409, "{\"code\":\"managed_session_writer_conflict\"}",
                        Map.of("code", "managed_session_writer_conflict")),
                new HarnessHttpFailure("Single open failed", null, 503,
                        "{\"code\":\"managed_session_open_failed\"}",
                        Map.of("code", "managed_session_open_failed")),
                new HarnessHttpFailure("Writer fenced", null, 503,
                        "{\"code\":\"managed_session_open_failed\",\"reason\":\"writer_fenced\"}",
                        Map.of("code", "managed_session_open_failed", "reason", "writer_fenced")),
                new HarnessHttpFailure("Open failure wrong status", null, 409,
                        "{\"code\":\"managed_session_open_failed\",\"reason\":\"tenant_guard_contended\"}",
                        Map.of("code", "managed_session_open_failed", "reason", "tenant_guard_contended")),
                new HarnessSessionRefusedFailure("Refused", null, 409, "session_refused"),
                new HarnessSessionRefusedFailure("Single open failed", null, 503, "managed_session_open_failed"),
                new HarnessSessionRefusedFailure("Writer fenced", null, 503,
                        "managed_session_open_failed", "writer_fenced"),
                new HarnessSessionRefusedFailure("Open failure wrong status", null, 409,
                        "managed_session_open_failed", "tenant_guard_contended"),
                new HarnessSessionRefusedFailure("Null code conflict", null, 409, null, null),
                new IllegalStateException("unavailable"));
    }

    @Test
    void capacityClassifierHandlesCyclesAndBoundaryDepth() {
        RuntimeException first = new RuntimeException("first");
        RuntimeException second = new RuntimeException("second", first);
        first.initCause(second);
        assertThat(WakeRecovery.isCapacityRejection(first)).isFalse();

        RuntimeException deepOk = new HarnessCapacityFailure("exhausted", null);
        for (int i = 0; i < 15; i++) {
            deepOk = new RuntimeException("wrap-" + i, deepOk);
        }
        assertThat(WakeRecovery.isCapacityRejection(deepOk)).isTrue();

        RuntimeException tooDeep = new HarnessCapacityFailure("exhausted", null);
        for (int i = 0; i < 16; i++) {
            tooDeep = new RuntimeException("wrap-" + i, tooDeep);
        }
        assertThat(WakeRecovery.isCapacityRejection(tooDeep)).isFalse();
    }

    @Test
    void scanRecordsBackpressureMetricWhenPoolSaturatedOrRejected() throws Exception {
        WakeRecoveryStore store = mock(WakeRecoveryStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        ChildResultRelayStore records = mock(ChildResultRelayStore.class);
        when(harness.isAvailable()).thenReturn(true);

        Candidate s1 = stampedCandidate("t1", "s1");
        Candidate s2 = stampedCandidate("t2", "s2");
        Candidate s3 = stampedCandidate("t1", "s3");
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any()))
                .thenReturn(new PendingPage(List.of(s1, s2, s3), null));
        when(store.claim(any(), anyLong())).thenReturn(true);

        CountDownLatch workerBlocked = new CountDownLatch(1);
        CountDownLatch releaseWorker = new CountDownLatch(1);
        doAnswer(inv -> {
            if ("s1".equals(inv.getArgument(1))) {
                workerBlocked.countDown();
                releaseWorker.await(5, TimeUnit.SECONDS);
            }
            return null;
        }).when(harness).recoverForWake(anyString(), anyString());

        ManagedAgentProperties properties = properties(1, 1, 4, 1, Duration.ofSeconds(30));
        List<String> outcomes = new CopyOnWriteArrayList<>();
        ThreadPoolExecutor pool = new ThreadPoolExecutor(
                1, 1, 0L, TimeUnit.MILLISECONDS, new LinkedBlockingQueue<>(1));
        try {
            WakeRecovery wake = new WakeRecovery(store, harness, records, properties, pool, 0);
            wake.configureMetrics(recordingMetrics(outcomes));

            // maxInFlight = threads(1) + queueCapacity(1) = 2 -> stops before claiming s3.
            wake.scan();
            assertThat(workerBlocked.await(5, TimeUnit.SECONDS)).isTrue();
            verify(store, never()).claim(eq(s3), anyLong());
            assertThat(count(outcomes, "wake:backpressure")).isEqualTo(1);

            // Second scan while still saturated exits before SQL and records backpressure again.
            wake.scan();
            verify(store, times(1)).findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any());
            verify(store, times(1)).suspectBoots();
            assertThat(count(outcomes, "wake:backpressure")).isEqualTo(2);

            releaseWorker.countDown();
            pool.shutdown();
            assertThat(pool.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        } finally {
            releaseWorker.countDown();
            pool.shutdownNow();
        }

        // Executor rejection also records backpressure and releases the reservation cleanly.
        AtomicInteger rejectCount = new AtomicInteger();
        Executor rejectingOnce = task -> {
            if (rejectCount.getAndIncrement() == 0) {
                throw new RejectedExecutionException("full");
            }
            task.run();
        };
        List<String> rejectOutcomes = new CopyOnWriteArrayList<>();
        WakeRecovery rejectingWake = new WakeRecovery(store, harness, records, properties, rejectingOnce, 0);
        rejectingWake.configureMetrics(recordingMetrics(rejectOutcomes));
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any()))
                .thenReturn(new PendingPage(List.of(s3), null));

        rejectingWake.scan();
        assertThat(rejectOutcomes).containsExactly("wake:backpressure");

        rejectingWake.scan();
        verify(harness).recoverForWake("t1", "s3");
        assertThat(rejectOutcomes).containsExactly("wake:backpressure", "wake:ok");
    }

    @Test
    void scanRecordsFairYieldMetricWhenSwitchingToExcludedPage() throws Exception {
        WakeRecoveryStore store = mock(WakeRecoveryStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        ChildResultRelayStore records = mock(ChildResultRelayStore.class);
        when(harness.isAvailable()).thenReturn(true);

        Candidate a1 = stampedCandidate("tenant-a", "a1");
        Candidate a2 = stampedCandidate("tenant-a", "a2");
        Candidate b1 = stampedCandidate("tenant-b", "b1");
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), eq(Set.of()), any(), any()))
                .thenReturn(new PendingPage(List.of(a1, a2), new WakeCursor(true, 100L, "tenant-a", "a2")))
                .thenReturn(new PendingPage(List.of(), null));
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), eq(Set.of("tenant-a")), any(), any()))
                .thenReturn(new PendingPage(List.of(b1), null));
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), eq(Set.of("tenant-a", "tenant-b")),
                any(), any())).thenReturn(new PendingPage(List.of(), null));
        when(store.claim(any(), anyLong())).thenReturn(true);

        CountDownLatch a1Blocked = new CountDownLatch(1);
        CountDownLatch releaseA1 = new CountDownLatch(1);
        CountDownLatch b1Done = new CountDownLatch(1);
        doAnswer(inv -> {
            String sid = inv.getArgument(1);
            if ("a1".equals(sid)) {
                a1Blocked.countDown();
                releaseA1.await(5, TimeUnit.SECONDS);
            } else if ("b1".equals(sid)) {
                b1Done.countDown();
            }
            return null;
        }).when(harness).recoverForWake(anyString(), anyString());

        ManagedAgentProperties properties = properties(1, 4, 2, 3, Duration.ofSeconds(30));
        List<String> outcomes = new CopyOnWriteArrayList<>();
        ThreadPoolExecutor pool = new ThreadPoolExecutor(
                2, 2, 0L, TimeUnit.MILLISECONDS, new LinkedBlockingQueue<>(4));
        try {
            WakeRecovery wake = new WakeRecovery(store, harness, records, properties, pool, 0);
            wake.configureMetrics(recordingMetrics(outcomes));

            wake.scan();
            assertThat(a1Blocked.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(b1Done.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(count(outcomes, "wake:fair_yield")).isGreaterThanOrEqualTo(1);
            verify(store).findPendingPage(eq("ws-1"), anyInt(), anySet(), eq(Set.of("tenant-a")), isNull(), any());
            verify(store).claim(eq(b1), anyLong());

            releaseA1.countDown();
            pool.shutdown();
            assertThat(pool.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        } finally {
            releaseA1.countDown();
            pool.shutdownNow();
        }
    }

    @Test
    void recoverClaimedRecordsDeferredLoopMetricOnlyWhenDeferUntilSucceeds() {
        WakeRecoveryStore store = mock(WakeRecoveryStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        ChildResultRelayStore records = mock(ChildResultRelayStore.class);
        when(harness.isAvailable()).thenReturn(true);

        Candidate deferredOk = unstampedCandidate("t1", "loop-ok");
        Candidate deferredFenced = unstampedCandidate("t1", "loop-fenced");
        when(store.findPendingPage(eq("ws-1"), anyInt(), anySet(), anySet(), any(), any()))
                .thenReturn(new PendingPage(List.of(deferredOk, deferredFenced), null));
        when(store.claim(any(), anyLong())).thenReturn(true);
        when(store.hasPendingInput(deferredOk)).thenReturn(Optional.empty());
        when(store.hasPendingInput(deferredFenced)).thenReturn(Optional.empty());
        when(store.deferredUntil(deferredOk)).thenReturn(500_000L);
        when(store.deferredUntil(deferredFenced)).thenReturn(500_000L);
        when(store.deferUntil(deferredOk, 500_000L)).thenReturn(true);
        when(store.deferUntil(deferredFenced, 500_000L)).thenReturn(false);

        ManagedAgentProperties properties = properties(2, 4, 4, 1, Duration.ofSeconds(30));
        List<String> outcomes = new CopyOnWriteArrayList<>();
        WakeRecovery wake = new WakeRecovery(store, harness, records, properties);
        wake.configureMetrics(recordingMetrics(outcomes));

        wake.scan();

        verify(store).deferUntil(deferredOk, 500_000L);
        verify(store).deferUntil(deferredFenced, 500_000L);
        verify(harness, never()).recoverForWake(anyString(), anyString());
        assertThat(outcomes).containsExactly("wake:deferred_loop");
    }

    private static ManagedAgentProperties properties(int threads, int queueCapacity,
            int pageSize, int pagesPerScan, Duration claimRetryDelay) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setWorkspaceId("ws-1");
        properties.getWakeRecovery().setThreads(threads);
        properties.getWakeRecovery().setQueueCapacity(queueCapacity);
        properties.getWakeRecovery().setPageSize(pageSize);
        properties.getWakeRecovery().setPagesPerScan(pagesPerScan);
        properties.getWakeRecovery().setClaimRetryDelay(claimRetryDelay);
        return properties;
    }

    private static Candidate stampedCandidate(String tenantId, String sessionId) {
        return new Candidate(tenantId, "ws-1", sessionId, 1L, 1L, 0L, null, null, true);
    }

    private static Candidate unstampedCandidate(String tenantId, String sessionId) {
        return new Candidate(tenantId, "ws-1", sessionId, 1L, 1L, 0L, null, null, false);
    }

    private static ManagedMetrics recordingMetrics(List<String> outcomes) {
        return new ManagedMetrics() {
            @Override
            public void recordRecovery(String kind, String outcome) {
                outcomes.add(kind + ":" + outcome);
            }
        };
    }

    private static int count(List<String> items, String target) {
        return (int) items.stream().filter(target::equals).count();
    }

    private static final class MutableClock extends Clock {
        private final AtomicLong nowMillis;

        private MutableClock(long initialMillis) {
            this.nowMillis = new AtomicLong(initialMillis);
        }

        private void advanceMillis(long deltaMillis) {
            nowMillis.addAndGet(deltaMillis);
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return Instant.ofEpochMilli(nowMillis.get());
        }

        @Override
        public long millis() {
            return nowMillis.get();
        }
    }
}
