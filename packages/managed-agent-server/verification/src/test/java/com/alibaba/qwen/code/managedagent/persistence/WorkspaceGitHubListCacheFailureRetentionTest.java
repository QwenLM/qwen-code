package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.ListOptions;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitHubListCache.Owner;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WorkspaceGitHubListCacheFailureRetentionTest {
    private static final String GIT = "a".repeat(64);
    private static final String OTHER = "b".repeat(64);
    private static final ListOptions OPEN = new ListOptions(false, false, null);
    private static final ListOptions MANUAL = new ListOptions(false, true, null);
    private static final Owner OWNER = new Owner("tenant", "actor", new WorkspaceSelection("workspace", "."));
    private final AtomicLong seconds = new AtomicLong();
    private final Semaphore slots = new Semaphore(2);
    private final WorkspaceGitHubListCache cache = new WorkspaceGitHubListCache(slots, () -> TimeUnit.SECONDS.toNanos(seconds.get()));
    private final AtomicInteger calls = new AtomicInteger();

    @AfterEach
    void close() {
        cache.close();
    }

    private static Map<String, Object> github() {
        return Map.of("protocolVersion", 1, "kind", "ok", "gitIdentity", GIT, "repositoryId", "repo-id",
                "repositoryName", "owner/repo", "visibility", "PUBLIC", "pullRequests", List.of(), "limit", 30,
                "truncated", false);
    }

    private static Map<String, Object> liveMap() {
        return Map.of("protocolVersion", 1, "kind", "ok", "pullRequests", List.of(), "limit", 30, "truncated", false,
                "cacheState", "live", "fetchedAt", 1L);
    }

    private Map<String, Object> read(ListOptions options, Supplier<String> local,
            Supplier<Map<String, Object>> fetch) {
        return read(options, local, fetch, System.nanoTime()
                + TimeUnit.MILLISECONDS.toNanos(WorkspaceGitHubListCache.REQUEST_BUDGET_MS));
    }

    private Map<String, Object> read(ListOptions options, Supplier<String> local,
            Supplier<Map<String, Object>> fetch, long deadline) {
        return cache.read(OWNER, options, "revision", "generation", local, () -> {}, () -> {
            calls.incrementAndGet();
            return Map.of("github", fetch.get());
        }, WorkspaceGitHubListCacheFailureRetentionTest::liveMap, deadline);
    }

    @Test
    void boundedProbeWaitTimeoutKeepsWarmEntryWithoutLeakingPermits() throws Exception {
        String seedId = (String) read(OPEN, () -> GIT, () -> github()).get("entryId");
        int seededCalls = calls.get();
        Semaphore probe = (Semaphore) ReflectionTestUtils.getField(cache, "probe");
        Semaphore queue = (Semaphore) ReflectionTestUtils.getField(cache, "queue");
        var held = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        Thread holder = Thread.ofVirtual().start(() -> {
            try {
                probe.acquire();
                held.countDown();
                release.await(6, TimeUnit.SECONDS);
                probe.release();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        });
        assertThat(held.await(5, TimeUnit.SECONDS)).isTrue();
        try {
            long timedDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(9);
            long started = System.nanoTime();
            assertThatThrownBy(() -> read(OPEN, () -> GIT, () -> github(), timedDeadline))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            e -> assertThat(e.getCode()).isEqualTo("workspace_files_busy"));
            long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started);
            assertThat(elapsedMs).isBetween(1_500L, 4_500L);
            assertThat(queue.availablePermits()).isEqualTo(9);
            assertThat(probe.availablePermits()).isZero();
        } finally {
            release.countDown();
            holder.join(5_000);
        }
        assertThat(probe.availablePermits()).isOne();
        assertThat(read(OPEN, () -> GIT, () -> github()))
                .containsEntry("entryId", seedId).containsEntry("cacheState", "fresh");
        assertThat(calls.get()).isEqualTo(seededCalls);
    }

    @Test
    void productionQwenVersionEnvelopeIsServedFromCache() {
        Map<String, Object> cached = cache.read(OWNER, OPEN, "revision", "generation", () -> GIT, () -> {},
                () -> Map.of("qwenVersion", "0.32.0", "github", github()),
                WorkspaceGitHubListCacheFailureRetentionTest::liveMap,
                System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(WorkspaceGitHubListCache.REQUEST_BUDGET_MS));
        assertThat(cached).containsEntry("kind", "ok");
        String entryId = (String) cached.get("entryId");
        assertThat(entryId).isNotBlank();
        assertThat(read(OPEN, () -> GIT, () -> github()))
                .containsEntry("entryId", entryId).containsEntry("cacheState", "fresh");
    }

    @Test
    void undersizedChildBudgetFailsFastWithBusyWithoutEvictingWarmEntry() {
        String seedId = (String) read(OPEN, () -> GIT, () -> github()).get("entryId");
        int seededCalls = calls.get();
        long tightDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(11);
        assertThatThrownBy(() -> WorkspaceGitHubListCache.listChildTimeout(tightDeadline))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        e -> assertThat(e.getCode()).isEqualTo("workspace_files_busy"));
        assertThatThrownBy(() -> read(MANUAL, () -> GIT, () -> {
            WorkspaceGitHubListCache.listChildTimeout(tightDeadline);
            return github();
        }, tightDeadline))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        e -> assertThat(e.getCode()).isEqualTo("workspace_files_busy"));
        assertThat(calls.get()).isEqualTo(seededCalls + 1);
        assertThat(read(OPEN, () -> GIT, () -> github()))
                .containsEntry("entryId", seedId).containsEntry("cacheState", "fresh");
        assertThat(calls.get()).isEqualTo(seededCalls + 1);
        long farDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(60);
        assertThat(WorkspaceGitHubListCache.listChildTimeout(farDeadline).toMillis()).isEqualTo(26_000L);
        long normalDeadline = System.nanoTime()
                + TimeUnit.MILLISECONDS.toNanos(WorkspaceGitHubListCache.REQUEST_BUDGET_MS);
        assertThat(WorkspaceGitHubListCache.listChildTimeout(normalDeadline).toMillis()).isBetween(21_000L, 23_000L);
    }

    @Test
    void slowInitialProbeAboveOldWindowStillLaunchesChildAndSucceeds() {
        AtomicInteger probes = new AtomicInteger();
        Supplier<String> slowInitial = () -> {
            if (probes.getAndIncrement() == 0) {
                try {
                    Thread.sleep(1_600);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            return GIT;
        };
        long deadline = System.nanoTime()
                + TimeUnit.MILLISECONDS.toNanos(WorkspaceGitHubListCache.REQUEST_BUDGET_MS);
        AtomicReference<Long> childBudgetMs = new AtomicReference<>();
        Map<String, Object> result = cache.read(OWNER, OPEN, "revision", "generation", slowInitial, () -> {},
                () -> {
                    childBudgetMs.set(WorkspaceGitHubListCache.listChildTimeout(deadline).toMillis());
                    return Map.of("qwenVersion", "0.32.0", "github", github());
                }, WorkspaceGitHubListCacheFailureRetentionTest::liveMap, deadline);
        assertThat(result).containsEntry("kind", "ok");
        assertThat(result.get("entryId")).isInstanceOf(String.class);
        assertThat(childBudgetMs.get()).isBetween(15_000L, 23_000L);
        assertThat(probes.get()).isGreaterThanOrEqualTo(1);
    }

    @Test
    void probeAndFetchProcessFailuresNeverEvictWarmEntry() {
        String seedId = (String) read(OPEN, () -> GIT, () -> github()).get("entryId");
        AtomicInteger localCalls = new AtomicInteger();
        Supplier<String> failingPostFetchProbe = () -> {
            if (localCalls.getAndIncrement() == 0) {
                return GIT;
            }
            throw new RuntimeBrokerException(409, "workspace_github_unavailable", "probe timeout", false);
        };
        assertThatThrownBy(() -> read(MANUAL, failingPostFetchProbe, () -> github(), System.nanoTime()
                + TimeUnit.MILLISECONDS.toNanos(WorkspaceGitHubListCache.REQUEST_BUDGET_MS)))
                .isInstanceOf(RuntimeBrokerException.class);
        int callsAfterFailedRefresh = calls.get();
        assertThat(read(OPEN, () -> GIT, () -> github()))
                .containsEntry("entryId", seedId).containsEntry("cacheState", "fresh");
        assertThat(calls.get()).isEqualTo(callsAfterFailedRefresh);

        assertThatThrownBy(() -> read(MANUAL, () -> GIT, () -> {
            throw new RuntimeBrokerException(503, "ssh_runtime_unavailable", "list child timeout", true);
        })).isInstanceOf(RuntimeBrokerException.class);
        int callsAfterChildFailure = calls.get();
        assertThat(read(OPEN, () -> GIT, () -> github()))
                .containsEntry("entryId", seedId).containsEntry("cacheState", "fresh");
        assertThat(calls.get()).isEqualTo(callsAfterChildFailure);

        Map<String, Object> liveFallback = read(OPEN, () -> {
            throw new RuntimeBrokerException(503, "workspace_github_unavailable", "probe child timeout", true);
        }, () -> github());
        assertThat(liveFallback).containsEntry("cacheState", "live");
        assertThat(calls.get()).isEqualTo(callsAfterChildFailure);
        assertThat(read(OPEN, () -> GIT, () -> github()))
                .containsEntry("entryId", seedId).containsEntry("cacheState", "fresh");
        assertThat(calls.get()).isEqualTo(callsAfterChildFailure);
    }

    @Test
    void postFetchProbeQueueSaturationDoesNotEvictWarmEntry() throws Exception {
        String seedId = (String) read(OPEN, () -> GIT, () -> github()).get("entryId");
        assertThat(calls.get()).isOne();
        var fetchStarted = new CountDownLatch(1);
        var releaseFetch = new CountDownLatch(1);
        var queue = (Semaphore) ReflectionTestUtils.getField(cache, "queue");

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            int drained = 0;
            try {
                var leader = pool.submit(() -> read(MANUAL, () -> GIT, () -> {
                    fetchStarted.countDown();
                    await(releaseFetch);
                    return github();
                }));
                assertThat(fetchStarted.await(5, TimeUnit.SECONDS)).isTrue();
                drained = queue.drainPermits();
                assertThat(drained).isEqualTo(9);
                releaseFetch.countDown();
                assertThatThrownBy(() -> leader.get(5, TimeUnit.SECONDS)).cause()
                        .isInstanceOfSatisfying(ManagedAgentException.class,
                                e -> assertThat(e.getCode()).isEqualTo("workspace_files_busy"));
            } finally {
                queue.release(drained);
                releaseFetch.countDown();
            }

            assertThat(read(OPEN, () -> GIT, () -> github()))
                    .containsEntry("entryId", seedId).containsEntry("cacheState", "fresh");
            assertThat(calls.get()).isEqualTo(2);
            assertThat(queue.availablePermits()).isEqualTo(9);
        }
    }

    @Test
    void postFetchProbeInterruptDoesNotEvictWarmEntry() throws Exception {
        String seedId = (String) read(OPEN, () -> GIT, () -> github()).get("entryId");
        var failInterrupted = new AtomicBoolean();
        var fetchStarted = new CountDownLatch(1);
        var releaseFetch = new CountDownLatch(1);
        Supplier<String> local = () -> {
            if (failInterrupted.get()) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("probe interrupted");
            }
            return GIT;
        };

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            try {
                var leader = pool.submit(() -> read(MANUAL, local, () -> {
                    fetchStarted.countDown();
                    await(releaseFetch);
                    return github();
                }));
                assertThat(fetchStarted.await(5, TimeUnit.SECONDS)).isTrue();
                failInterrupted.set(true);
                releaseFetch.countDown();
                assertThatThrownBy(() -> leader.get(5, TimeUnit.SECONDS)).cause()
                        .isInstanceOf(IllegalStateException.class);
            } finally {
                releaseFetch.countDown();
            }

            assertThat(read(OPEN, () -> GIT, () -> github()))
                    .containsEntry("entryId", seedId).containsEntry("cacheState", "fresh");
            assertThat(calls.get()).isEqualTo(2);
        }
    }

    @Test
    void postFetchIdentityMismatchStillEvictsWarmEntry() throws Exception {
        String seedId = (String) read(OPEN, () -> GIT, () -> github()).get("entryId");
        assertThat(calls.get()).isOne();
        var probes = new AtomicInteger();
        // Initial probe for the refresh key stays GIT; post-fetch probe sees a different identity.
        Supplier<String> refreshLocal = () -> probes.getAndIncrement() == 0 ? GIT : OTHER;

        assertThatThrownBy(() -> read(MANUAL, refreshLocal, () -> github()))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(calls.get()).isEqualTo(2);

        Map<String, Object> afterRestore = read(OPEN, () -> GIT, () -> github());
        assertThat(afterRestore.get("entryId")).isNotEqualTo(seedId);
        assertThat(calls.get()).isEqualTo(3);
    }

    private static void await(CountDownLatch latch) {
        try {
            assertThat(latch.await(5, TimeUnit.SECONDS)).isTrue();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new AssertionError(interrupted);
        }
    }
}
