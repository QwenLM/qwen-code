package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.ListOptions;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitHubListCache.Owner;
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
        return cache.read(OWNER, options, "revision", "generation", local, () -> {}, () -> {
            calls.incrementAndGet();
            return Map.of("github", fetch.get());
        }, WorkspaceGitHubListCacheFailureRetentionTest::liveMap);
    }

    @Test
    void listChildTimeoutClampsToRemainingRequestBudget() {
        assertThat(WorkspaceGitHubListCache.listChildTimeout(System.nanoTime() + TimeUnit.SECONDS.toNanos(60)).toMillis())
                .isEqualTo(26_000L);
        long near = WorkspaceGitHubListCache.listChildTimeout(System.nanoTime() + TimeUnit.SECONDS.toNanos(12)).toMillis();
        assertThat(near).isBetween(4_000L, 6_500L);
        assertThat(WorkspaceGitHubListCache.listChildTimeout(System.nanoTime() + TimeUnit.SECONDS.toNanos(4)).toMillis())
                .isEqualTo(1_000L);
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
