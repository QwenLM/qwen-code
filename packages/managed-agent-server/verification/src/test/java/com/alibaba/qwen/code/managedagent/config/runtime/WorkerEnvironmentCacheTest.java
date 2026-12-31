package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WorkerEnvironmentCacheTest {
    private static final Instant START = Instant.parse("2026-12-31T00:00:00Z");
    private static final Duration FRESHNESS = Duration.ofSeconds(30);
    private static final RuntimeScope SCOPE = new RuntimeScope(
            "tenant", "workspace", "1", "/workspace", "sha256:" + "a".repeat(64), "session");
    private static final RuntimeProvisionRequest REQUEST = new RuntimeProvisionRequest(
            SCOPE, "session-1", "static");

    @Test
    void reusesFreshObservationUntilExpiryOrClockRewind() {
        MutableClock clock = new MutableClock(START);
        AtomicInteger probes = new AtomicInteger();
        AtomicReference<Map<String, String>> currentLabels = new AtomicReference<>(
                Map.of("platform", "linux", "arch", "arm64"));
        WorkerEnvironmentCache cache = new WorkerEnvironmentCache(
                ignored -> true,
                ignored -> {
                    probes.incrementAndGet();
                    return CompletableFuture.completedFuture(currentLabels.get());
                },
                FRESHNESS,
                clock);
        RuntimeBindingRecord binding = binding("binding-1", 1L, RuntimeBindingRecord.State.READY, false,
                lease("runtime-1", "http://127.0.0.1:4100", "secret-token-1", "lease-1", 1L));

        assertThat(cache.observe(binding)).isEqualTo(Map.of("platform", "linux", "arch", "arm64"));
        assertThat(probes.get()).isEqualTo(1);

        currentLabels.set(Map.of("platform", "linux", "arch", "x64"));
        clock.advance(Duration.ofMillis(29_999));
        assertThat(cache.observe(binding)).isEqualTo(Map.of("platform", "linux", "arch", "arm64"));
        assertThat(probes.get()).isEqualTo(1);

        clock.advance(Duration.ofMillis(1));
        assertThat(cache.observe(binding)).isEqualTo(Map.of("platform", "linux", "arch", "x64"));
        assertThat(probes.get()).isEqualTo(2);

        currentLabels.set(Map.of("platform", "darwin", "arch", "arm64"));
        clock.advance(Duration.ofMillis(-500));
        assertThat(cache.observe(binding)).isEqualTo(Map.of("platform", "darwin", "arch", "arm64"));
        assertThat(probes.get()).isEqualTo(3);
    }

    @Test
    void evictsImmediatelyWhenColdDrainingNonReadyOrLeaseChanges() {
        MutableClock clock = new MutableClock(START);
        AtomicBoolean warm = new AtomicBoolean(true);
        AtomicInteger probes = new AtomicInteger();
        WorkerEnvironmentCache cache = new WorkerEnvironmentCache(
                ignored -> warm.get(),
                ignored -> CompletableFuture.completedFuture(
                        Map.of("platform", "linux", "arch", "arm64", "probe", Integer.toString(probes.incrementAndGet()))),
                FRESHNESS,
                clock);
        RuntimeLease baseLease = lease("runtime-1", "http://127.0.0.1:4100", "secret-token-1", "lease-1", 1L);
        RuntimeBindingRecord ready = binding("binding-1", 1L, RuntimeBindingRecord.State.READY, false, baseLease);

        assertThat(cache.observe(ready)).containsEntry("probe", "1");
        assertThat(cache.observe(ready)).containsEntry("probe", "1");

        warm.set(false);
        assertThat(cache.observe(ready)).containsEntry("probe", "2");
        assertThat(cache.observe(ready)).containsEntry("probe", "3");

        warm.set(true);
        assertThat(cache.observe(ready)).containsEntry("probe", "4");
        assertThat(cache.observe(ready)).containsEntry("probe", "4");

        RuntimeBindingRecord draining = binding("binding-1", 1L, RuntimeBindingRecord.State.READY, true, baseLease);
        assertThat(cache.observe(draining)).containsEntry("probe", "5");
        assertThat(cache.observe(ready)).containsEntry("probe", "6");
        assertThat(cache.observe(ready)).containsEntry("probe", "6");

        RuntimeBindingRecord lost = binding("binding-1", 1L, RuntimeBindingRecord.State.LOST, false, baseLease);
        assertThat(cache.observe(lost)).containsEntry("probe", "7");
        assertThat(cache.observe(ready)).containsEntry("probe", "8");

        List<RuntimeBindingRecord> distinctIdentities = List.of(
                binding("binding-2", 1L, RuntimeBindingRecord.State.READY, false, baseLease),
                binding("binding-1", 2L, RuntimeBindingRecord.State.READY, false, baseLease),
                binding("binding-1", 1L, RuntimeBindingRecord.State.READY, false,
                        lease("runtime-2", "http://127.0.0.1:4100", "secret-token-1", "lease-1", 1L)),
                binding("binding-1", 1L, RuntimeBindingRecord.State.READY, false,
                        lease("runtime-1", "http://127.0.0.1:4101", "secret-token-1", "lease-1", 1L)),
                binding("binding-1", 1L, RuntimeBindingRecord.State.READY, false,
                        lease("runtime-1", "http://127.0.0.1:4100", "secret-token-2", "lease-1", 1L)),
                binding("binding-1", 1L, RuntimeBindingRecord.State.READY, false,
                        lease("runtime-1", "http://127.0.0.1:4100", "secret-token-1", "lease-2", 1L)),
                binding("binding-1", 1L, RuntimeBindingRecord.State.READY, false,
                        lease("runtime-1", "http://127.0.0.1:4100", "secret-token-1", "lease-1", 2L)));
        int expectedProbes = 8;
        for (RuntimeBindingRecord distinct : distinctIdentities) {
            expectedProbes++;
            assertThat(cache.observe(distinct)).containsEntry("probe", Integer.toString(expectedProbes));
        }
    }

    @Test
    void deduplicatesConcurrentProbesForSameLease() throws Exception {
        MutableClock clock = new MutableClock(START);
        AtomicInteger probes = new AtomicInteger();
        CountDownLatch probeStarted = new CountDownLatch(1);
        CompletableFuture<Map<String, String>> pending = new CompletableFuture<>();
        WorkerEnvironmentCache cache = new WorkerEnvironmentCache(
                ignored -> true,
                ignored -> {
                    probes.incrementAndGet();
                    probeStarted.countDown();
                    return pending;
                },
                FRESHNESS,
                clock);
        RuntimeBindingRecord binding = binding("binding-1", 1L, RuntimeBindingRecord.State.READY, false,
                lease("runtime-1", "http://127.0.0.1:4100", "secret-token-1", "lease-1", 1L));

        CountDownLatch readyToStart = new CountDownLatch(4);
        CountDownLatch releaseCallers = new CountDownLatch(1);
        try (ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor()) {
            List<Future<Map<String, String>>> futures = new ArrayList<>();
            for (int i = 0; i < 4; i++) {
                futures.add(executor.submit(() -> {
                    readyToStart.countDown();
                    assertThat(releaseCallers.await(5, TimeUnit.SECONDS)).isTrue();
                    return cache.observe(binding);
                }));
            }
            assertThat(readyToStart.await(5, TimeUnit.SECONDS)).isTrue();
            releaseCallers.countDown();
            assertThat(probeStarted.await(5, TimeUnit.SECONDS)).isTrue();
            pending.complete(Map.of("platform", "darwin", "arch", "arm64"));

            for (Future<Map<String, String>> future : futures) {
                assertThat(future.get(5, TimeUnit.SECONDS))
                        .isEqualTo(Map.of("platform", "darwin", "arch", "arm64"));
            }
        }
        assertThat(probes.get()).isEqualTo(1);
        assertThat(cache.observe(binding)).isEqualTo(Map.of("platform", "darwin", "arch", "arm64"));
        assertThat(probes.get()).isEqualTo(1);
    }

    @Test
    void neverCachesEmptyOrFailingProbesAndSupportsInvalidation() {
        MutableClock clock = new MutableClock(START);
        AtomicInteger probes = new AtomicInteger();
        AtomicReference<CompletableFuture<Map<String, String>>> response = new AtomicReference<>(
                CompletableFuture.completedFuture(Map.of()));
        WorkerEnvironmentCache cache = new WorkerEnvironmentCache(
                ignored -> true,
                ignored -> {
                    probes.incrementAndGet();
                    return response.get();
                },
                FRESHNESS,
                clock);
        RuntimeBindingRecord binding = binding("binding-1", 1L, RuntimeBindingRecord.State.READY, false,
                lease("runtime-1", "http://127.0.0.1:4100", "secret-token-1", "lease-1", 1L));

        assertThat(cache.observe(binding)).isEmpty();
        assertThat(cache.observe(binding)).isEmpty();
        assertThat(probes.get()).isEqualTo(2);

        response.set(CompletableFuture.completedFuture(Map.of("platform", "linux", "arch", "arm64")));
        assertThat(cache.observe(binding)).isEqualTo(Map.of("platform", "linux", "arch", "arm64"));
        assertThat(cache.observe(binding)).isEqualTo(Map.of("platform", "linux", "arch", "arm64"));
        assertThat(probes.get()).isEqualTo(3);

        cache.invalidateLease("lease-1");
        assertThat(cache.observe(binding)).isEqualTo(Map.of("platform", "linux", "arch", "arm64"));
        assertThat(probes.get()).isEqualTo(4);

        clock.advance(Duration.ofSeconds(30));
        response.set(CompletableFuture.failedFuture(new IOException("worker unreachable")));
        assertThatThrownBy(() -> cache.observe(binding))
                .isInstanceOf(CompletionException.class)
                .hasCauseInstanceOf(IOException.class);
        assertThat(probes.get()).isEqualTo(5);

        response.set(CompletableFuture.completedFuture(Map.of("platform", "linux", "arch", "x64")));
        assertThat(cache.observe(binding)).isEqualTo(Map.of("platform", "linux", "arch", "x64"));
        assertThat(probes.get()).isEqualTo(6);

        cache.clear();
        assertThat(cache.observe(binding)).isEqualTo(Map.of("platform", "linux", "arch", "x64"));
        assertThat(probes.get()).isEqualTo(7);
        assertThat(cache.observe(null)).isEmpty();
    }

    @Test
    void zeroFreshnessDisablesCachingAndCapacityRemainsBounded() {
        MutableClock clock = new MutableClock(START);
        AtomicInteger zeroProbes = new AtomicInteger();
        WorkerEnvironmentCache disabled = new WorkerEnvironmentCache(
                ignored -> true,
                ignored -> CompletableFuture.completedFuture(
                        Map.of("platform", "linux", "arch", "arm64", "n", Integer.toString(zeroProbes.incrementAndGet()))),
                Duration.ZERO,
                clock);
        RuntimeBindingRecord first = binding("binding-0", 1L, RuntimeBindingRecord.State.READY, false,
                lease("runtime-0", "http://127.0.0.1:4100", "secret-token-0", "lease-0", 1L));
        assertThat(disabled.observe(first)).containsEntry("n", "1");
        assertThat(disabled.observe(first)).containsEntry("n", "2");

        AtomicInteger boundedProbes = new AtomicInteger();
        WorkerEnvironmentCache bounded = new WorkerEnvironmentCache(
                ignored -> true,
                ignored -> {
                    boundedProbes.incrementAndGet();
                    return CompletableFuture.completedFuture(Map.of("platform", "linux", "arch", "arm64"));
                },
                FRESHNESS,
                clock);
        for (int i = 0; i < WorkerEnvironmentCache.MAX_ENTRIES + 8; i++) {
            RuntimeBindingRecord entry = binding("binding-" + i, 1L, RuntimeBindingRecord.State.READY, false,
                    lease("runtime-" + i, "http://127.0.0.1:4100", "secret-token-" + i, "lease-" + i, 1L));
            bounded.observe(entry);
        }
        RuntimeBindingRecord latest = binding(
                "binding-" + (WorkerEnvironmentCache.MAX_ENTRIES + 7),
                1L,
                RuntimeBindingRecord.State.READY,
                false,
                lease(
                        "runtime-" + (WorkerEnvironmentCache.MAX_ENTRIES + 7),
                        "http://127.0.0.1:4100",
                        "secret-token-" + (WorkerEnvironmentCache.MAX_ENTRIES + 7),
                        "lease-" + (WorkerEnvironmentCache.MAX_ENTRIES + 7),
                        1L));
        int beforeHit = boundedProbes.get();
        bounded.observe(latest);
        assertThat(boundedProbes.get()).isEqualTo(beforeHit);
    }

    private static RuntimeLease lease(
            String runtimeId, String endpoint, String token, String leaseId, long epoch) {
        return new RuntimeLease(runtimeId, URI.create(endpoint), token, leaseId, epoch);
    }

    private static RuntimeBindingRecord binding(
            String bindingId,
            long generation,
            RuntimeBindingRecord.State state,
            boolean drainRequested,
            RuntimeLease lease) {
        return new RuntimeBindingRecord(
                bindingId, REQUEST, generation, state, lease, drainRequested, null, null, 0L, 1L, START, START);
    }

    private static final class MutableClock extends Clock {
        private Instant instant;

        private MutableClock(Instant initial) {
            this.instant = initial;
        }

        void advance(Duration delta) {
            this.instant = this.instant.plus(delta);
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
            return instant;
        }
    }
}
