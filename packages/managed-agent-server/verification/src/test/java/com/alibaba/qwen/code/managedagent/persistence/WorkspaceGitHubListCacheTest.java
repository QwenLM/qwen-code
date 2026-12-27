package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.ListOptions;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitHubListCache.Owner;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.WorkspaceToken;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class WorkspaceGitHubListCacheTest extends WorkspaceFileStoreFixture {
    private static final String GIT = "a".repeat(64);
    private static final ListOptions OPEN = new ListOptions(false, false, null);
    private static final ListOptions MANUAL = new ListOptions(false, true, null);
    private static final Owner OWNER = new Owner("tenant", "actor", new WorkspaceSelection("workspace", "."));
    private final AtomicLong seconds = new AtomicLong();
    private final Semaphore slots = new Semaphore(2);
    private final WorkspaceGitHubListCache cache = new WorkspaceGitHubListCache(slots, () -> TimeUnit.SECONDS.toNanos(seconds.get()));
    private final AtomicInteger calls = new AtomicInteger();
    private final AtomicInteger checks = new AtomicInteger();

    @AfterEach
    void close() {
        files.close();
        cache.close();
    }

    private static Map<String, Object> github(String visibility) {
        return Map.of("protocolVersion", 1, "kind", "ok", "gitIdentity", GIT, "repositoryId", "repo-id",
                "repositoryName", "owner/repo", "visibility", visibility, "pullRequests", List.of(), "limit", 30, "truncated", false);
    }

    private Map<String, Object> read(ListOptions options, Supplier<Map<String, Object>> worker) {
        return cache.read(OWNER, options, "revision", "generation", () -> GIT, checks::incrementAndGet, () -> {
            calls.incrementAndGet();
            return Map.of("github", worker.get());
        });
    }

    private Map<String, Object> open() {
        return read(OPEN, () -> github("PUBLIC"));
    }

    @Test
    void agesFromStartAndOnlyRetainsTheMatchingVersionAfterATrustedTimeout() {
        var first = read(OPEN, () -> {
            seconds.set(10);
            return github("PUBLIC");
        });
        String id = (String) first.get("entryId");
        assertThat(first).containsEntry("cacheState", "live").containsEntry("remainingMs", 590000L)
                .doesNotContainKeys("gitIdentity", "repositoryId", "repositoryName", "visibility");
        seconds.set(59);
        assertThat(open()).containsEntry("cacheState", "fresh").containsEntry("fetchedAt", first.get("fetchedAt"));
        seconds.set(60);
        assertThat(open()).containsEntry("cacheState", "stale");
        var auto = new ListOptions(true, false, id);
        var timeout = Map.<String, Object>of("protocolVersion", 1, "kind", "listTimeout", "gitIdentity", GIT);
        assertThat(read(auto, () -> timeout)).isEqualTo(Map.of("kind", "revalidationTimeout", "retainEntryId", id,
                "remainingMs", 540000L, "retryAfterMs", 30000L));
        seconds.set(61);
        assertThat(read(auto, () -> github("PUBLIC"))).containsEntry("retryAfterMs", 29000L);
        assertThat(calls.get()).isEqualTo(2);
        assertThatThrownBy(() -> read(new ListOptions(false, true, "other"), () -> timeout)).isInstanceOf(ManagedAgentException.class);
        seconds.set(599);
        assertThat(open()).containsEntry("remainingMs", 1000L);
        seconds.set(600);
        var replacement = open();
        assertThat(replacement.get("entryId")).isNotEqualTo(id);
        assertThat(read(auto, () -> timeout)).containsEntry("entryId", replacement.get("entryId"));
        assertThat(calls.get()).isEqualTo(4);
    }

    @Test
    void manualTimeoutExposesCooldownOnlyOnceTheEntryIsStale() {
        String id = (String) open().get("entryId");
        seconds.set(50);
        var timeout = read(new ListOptions(false, true, id),
                () -> Map.of("protocolVersion", 1, "kind", "listTimeout", "gitIdentity", GIT));
        assertThat(timeout).containsEntry("kind", "revalidationTimeout").containsEntry("retainEntryId", id)
                .containsEntry("retryAfterMs", 30000L);
        seconds.set(59);
        assertThat(open()).containsEntry("cacheState", "fresh").containsEntry("entryId", id).doesNotContainKey("retryAfterMs");
        seconds.set(60);
        assertThat(open()).containsEntry("cacheState", "stale").containsEntry("retryAfterMs", 20000L);
        seconds.set(80);
        assertThat(open()).containsEntry("cacheState", "stale").doesNotContainKey("retryAfterMs");
        assertThat(calls.get()).isEqualTo(2);
    }

    @Test
    void privateReplacementFencesLatePublicReadByNameEvenWhenBothKeysWereCold() throws Exception {
        var started = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var old = pool.submit(() -> read(OPEN, () -> {
                started.countDown();
                await(release);
                return github("PUBLIC");
            }));
            await(started);
            var replacement = new HashMap<>(github("PRIVATE"));
            replacement.put("repositoryName", "Owner/Repo");
            replacement.put("repositoryId", "new-id");
            var other = new Owner("tenant", "other", OWNER.workspace());
            assertThat(cache.read(other, OPEN, "revision", "generation", () -> GIT, checks::incrementAndGet,
                    () -> Map.of("github", replacement))).doesNotContainKey("entryId");
            release.countDown();
            assertThatThrownBy(old::get).hasCauseInstanceOf(ManagedAgentException.class);
            assertThat(read(OPEN, () -> replacement)).containsEntry("cacheState", "live").doesNotContainKey("entryId");
            assertThat(calls.get()).isEqualTo(2);
        }
    }

    @Test
    void rejectsUntrustedResponsesAndRevokesThePreviousVersion() {
        var malformed = new HashMap<>(github("PUBLIC"));
        malformed.remove("pullRequests");
        for (var bad : List.of(malformed, Map.of("kind", "listUnavailable", "protocolVersion", 1),
                Map.of("kind", "listTimeout", "gitIdentity", "b".repeat(64), "protocolVersion", 1),
                Map.of("kind", "listTimeout", "gitIdentity", GIT, "protocolVersion", 1, "error", true))) {
            var first = open();
            assertThatThrownBy(() -> read(MANUAL, () -> new HashMap<>(bad))).isInstanceOf(ManagedAgentException.class);
            assertThat(open().get("entryId")).isNotEqualTo(first.get("entryId"));
        }
        var row = new HashMap<String, Object>(Map.of("number", 1, "title", "title", "headRefName", "feature", "author", "",
                "url", "https://github.com/owner/repo/pull/1", "state", "draft", "updatedAt", 123, "checks", "pending", "headSha", "a".repeat(40)));
        row.put("reviewDecision", null);
        malformed.put("pullRequests", List.of(row));
        assertThat(read(MANUAL, () -> malformed)).containsEntry("pullRequests", List.of(row));
        malformed.put("pullRequests", List.of(row, row));
        assertThatThrownBy(() -> read(MANUAL, () -> malformed)).isInstanceOf(ManagedAgentException.class);
        row.put("url", "https://github.com/other/repo/pull/1");
        malformed.put("pullRequests", List.of(row));
        assertThatThrownBy(() -> read(MANUAL, () -> malformed)).isInstanceOf(ManagedAgentException.class);
    }

    private static void await(CountDownLatch latch) {
        try {
            assertThat(latch.await(5, TimeUnit.SECONDS)).isTrue();
        } catch (InterruptedException interrupted) {
            throw new AssertionError(interrupted);
        }
    }

    private static void awaitWaiting(Thread thread) throws InterruptedException {
        long end = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        while (thread.getState() != Thread.State.WAITING && System.nanoTime() < end) {
            Thread.sleep(1);
        }
        assertThat(thread.getState()).isEqualTo(Thread.State.WAITING);
    }

    @Test
    void cancellationDetachesOnlyOneReaderAndPrivateProofFencesOtherColdKeys() throws Exception {
        var started = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var cancelled = new java.util.concurrent.FutureTask<>(() -> read(OPEN, () -> {
            started.countDown();
            await(release);
            return github("PUBLIC");
        }));
        var first = Thread.ofVirtual().start(cancelled);
        await(started);
        var result = new java.util.concurrent.FutureTask<>(this::open);
        var follower = Thread.ofVirtual().start(result);
        awaitWaiting(follower);
        first.interrupt();
        assertThatThrownBy(() -> cancelled.get(2, TimeUnit.SECONDS)).hasCauseInstanceOf(ManagedAgentException.class);
        release.countDown();
        assertThat(result.get(5, TimeUnit.SECONDS)).containsKey("entryId");
        assertThat(calls.get()).isOne();
        var seen = new CountDownLatch(1);
        var finish = new CountDownLatch(1);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var competing = pool.submit(() -> cache.read(new Owner("tenant", "other", OWNER.workspace()), OPEN,
                    "revision", "generation", () -> GIT, () -> {}, () -> {
                        seen.countDown();
                        await(finish);
                        return Map.of("github", github("PUBLIC"));
                    }));
            await(seen);
            assertThat(read(MANUAL, () -> github("PRIVATE"))).doesNotContainKey("entryId");
            finish.countDown();
            assertThatThrownBy(competing::get).hasCauseInstanceOf(ManagedAgentException.class);
            assertThat(open()).containsEntry("cacheState", "live");
        }
    }

    private Map<String, Object> other(ListOptions options, Map<String, Object> result) {
        return cache.read(new Owner("tenant", "other", OWNER.workspace()), options, "revision", "generation",
                () -> GIT, checks::incrementAndGet, () -> Map.of("github", result));
    }

    @Test
    void revokedRefreshStillRevokesOlderPublicEntriesButNotItsSuccessor() throws Exception {
        open();
        var previous = other(OPEN, github("PUBLIC"));
        var started = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var old = pool.submit(() -> read(MANUAL, () -> {
                started.countDown();
                await(release);
                return github("PRIVATE");
            }));
            await(started);
            cache.revoke("tenant", "actor", "workspace");
            var next = open();
            release.countDown();
            assertThatThrownBy(old::get).hasCauseInstanceOf(ManagedAgentException.class);
            assertThat(open()).containsEntry("entryId", next.get("entryId"));
            assertThat(other(OPEN, github("PUBLIC"))).containsEntry("cacheState", "live")
                    .doesNotContainEntry("entryId", previous.get("entryId"));
        }
    }

    @Test
    void privateReadersDoNotInvalidateEachOtherEvenWithExistingPublicEntries() throws Exception {
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            for (boolean warm : List.of(false, true)) {
                if (warm) {
                    open();
                    other(OPEN, github("PUBLIC"));
                }
                var started = new CountDownLatch(1);
                var release = new CountDownLatch(1);
                var first = pool.submit(() -> read(MANUAL, () -> {
                    started.countDown();
                    await(release);
                    return github("PRIVATE");
                }));
                await(started);
                assertThat(other(MANUAL, github("PRIVATE"))).containsEntry("kind", "ok").doesNotContainKey("entryId");
                release.countDown();
                assertThat(first.get()).containsEntry("kind", "ok").doesNotContainKey("entryId");
                assertThat(read(OPEN, () -> github("PRIVATE"))).doesNotContainKey("entryId");
            }
        }
    }

    @Test
    void lastReaderCancelsDetachedFlightWithoutRemovingSuccessor() throws Exception {
        var started = new CountDownLatch(1);
        var interrupted = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var old = pool.submit(() -> read(OPEN, () -> {
                started.countDown();
                try {
                    release.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException cancelled) {
                    interrupted.countDown();
                    Thread.currentThread().interrupt();
                }
                return github("PUBLIC");
            }));
            await(started);
            cache.revoke("tenant", "actor", "workspace");
            var next = open();
            old.cancel(true);
            assertThat(interrupted.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(slots.tryAcquire(2, 2, TimeUnit.SECONDS)).isTrue();
            slots.release(2);
            assertThat(open()).containsEntry("entryId", next.get("entryId"));
        } finally {
            release.countDown();
        }
    }

    private static Map<String, Object> failure(String kind, String visibility) {
        return Map.of("protocolVersion", 1, "kind", kind, "gitIdentity", GIT, "repositoryId", "repo-id",
                "repositoryName", "owner/repo", "visibility", visibility);
    }

    @Test
    void onlyExactPublicTimeoutProofCanRetainTheDisplayedEntry() {
        String id = (String) open().get("entryId");
        var manual = new ListOptions(false, true, id);
        assertThat(read(manual, () -> failure("listTimeout", "PUBLIC"))).containsEntry("retainEntryId", id);
        for (String field : List.of("repositoryId", "repositoryName", "visibility")) {
            var changed = new HashMap<>(failure("listTimeout", "PUBLIC"));
            changed.put(field, switch (field) {
                case "repositoryName" -> "Owner/Repo";
                case "repositoryId" -> "replacement";
                default -> "INTERNAL";
            });
            var previous = (String) open().get("entryId");
            assertThatThrownBy(() -> read(new ListOptions(false, true, previous), () -> changed))
                    .isInstanceOf(ManagedAgentException.class);
            assertThat(open().get("entryId")).isNotEqualTo(previous);
        }
    }

    @Test
    void failedPageProofRevokesOtherReadersAndFencesColdPublicResults() throws Exception {
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var replacement = new HashMap<>(failure("listTimeout", "PUBLIC"));
            replacement.put("repositoryId", "new-id");
            for (var error : List.of(replacement, failure("listTimeout", "PRIVATE"), failure("listUnavailable", "PRIVATE"),
                    failure("listUnavailable", "PUBLIC"))) {
                var previous = open();
                var started = new CountDownLatch(1);
                var release = new CountDownLatch(1);
                var cold = pool.submit(() -> cache.read(new Owner("tenant", "third", OWNER.workspace()), OPEN,
                        "revision", "generation", () -> GIT, checks::incrementAndGet, () -> {
                            started.countDown();
                            await(release);
                            return Map.of("github", github("PUBLIC"));
                        }));
                await(started);
                assertThatThrownBy(() -> other(MANUAL, error)).isInstanceOf(ManagedAgentException.class);
                release.countDown();
                assertThatThrownBy(cold::get).hasCauseInstanceOf(ManagedAgentException.class);
                assertThat(open().get("entryId")).isNotEqualTo(previous.get("entryId"));
            }
        }
    }

    @Test
    void invalidatedColdFlightCannotOverwriteOrDeleteItsSuccessor() throws Exception {
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            for (boolean fail : List.of(false, true)) {
                var started = new CountDownLatch(1);
                var release = new CountDownLatch(1);
                var old = pool.submit(() -> read(MANUAL, () -> {
                    started.countDown();
                    await(release);
                    return fail ? Map.of() : github("PUBLIC");
                }));
                await(started);
                cache.revoke("tenant", "actor", "workspace");
                var next = open();
                release.countDown();
                assertThatThrownBy(old::get).isInstanceOf(ExecutionException.class);
                assertThat(open()).containsEntry("entryId", next.get("entryId"));
                assertThat(slots.availablePermits()).isEqualTo(2);
            }
        }
    }

    @Test
    void revocationAfterPrivatePublicationStopsLeaderDelivery() {
        var executor = mock(ExecutorService.class);
        var workers = (ExecutorService) ReflectionTestUtils.getField(cache, "tasks");
        try {
            when(executor.submit(org.mockito.ArgumentMatchers.<Callable<?>>any())).thenAnswer(invocation -> {
                Callable<?> work = invocation.getArgument(0);
                return workers.submit(() -> {
                    var result = work.call();
                    cache.revoke("tenant", null, "workspace");
                    return result;
                });
            });
            ReflectionTestUtils.setField(cache, "tasks", executor);
            assertThatThrownBy(() -> read(OPEN, () -> github("PRIVATE"))).isInstanceOf(ManagedAgentException.class);
            assertThat(calls.get()).isOne();
            assertThat(slots.availablePermits()).isEqualTo(2);
        } finally {
            ReflectionTestUtils.setField(cache, "tasks", workers);
        }
    }

    @Test
    void fullFollowerProbeQueueDoesNotEvictPublishedEntry() throws Exception {
        var leaderChecks = new AtomicInteger();
        var queue = (Semaphore) ReflectionTestUtils.getField(cache, "queue");
        var started = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var leader = pool.submit(() -> cache.read(OWNER, OPEN, "revision", "generation", () -> GIT, () -> {
                if (leaderChecks.incrementAndGet() == 2) {
                    assertThat(queue.drainPermits()).isEqualTo(9);
                }
            }, () -> {
                started.countDown();
                await(release);
                return Map.of("github", github("PUBLIC"));
            }));
            await(started);
            var follower = new java.util.concurrent.FutureTask<>(this::open);
            awaitWaiting(Thread.ofVirtual().start(follower));
            release.countDown();
            assertThatThrownBy(follower::get).cause().isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_files_busy"));
            queue.release(9);
            assertThat(open()).containsEntry("entryId", leader.get().get("entryId")).containsEntry("cacheState", "fresh");
            assertThat(calls.get()).isZero();
        }
    }

    @Test
    void followersRecheckIndependentlyAndNeverReceivePrivateRows() throws Exception {
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            for (String visibility : List.of("PUBLIC", "PRIVATE", "INTERNAL")) {
                var started = new CountDownLatch(1);
                var release = new CountDownLatch(1);
                var joining = new CountDownLatch(2);
                var threads = new java.util.concurrent.ConcurrentLinkedQueue<Thread>();
                var first = pool.submit(() -> read(MANUAL, () -> {
                    started.countDown();
                    await(release);
                    return github(visibility);
                }));
                await(started);
                var follower = (Supplier<Map<String, Object>>) () -> cache.read(OWNER, MANUAL, "revision", "generation",
                        () -> GIT, () -> {
                            checks.incrementAndGet();
                            threads.add(Thread.currentThread());
                            joining.countDown();
                        }, () -> { throw new AssertionError(); });
                var second = pool.submit(follower::get);
                var third = pool.submit(follower::get);
                await(joining);
                for (var thread : threads) {
                    awaitWaiting(thread);
                }
                release.countDown();
                var result = first.get();
                if ("PUBLIC".equals(visibility)) {
                    assertThat(second.get()).isEqualTo(result);
                    assertThat(third.get()).isEqualTo(result);
                    assertThat(checks.get()).isEqualTo(6);
                } else {
                    assertThat(result).doesNotContainKeys("entryId", "remainingMs");
                    assertThatThrownBy(second::get).hasCauseInstanceOf(ManagedAgentException.class);
                    assertThatThrownBy(third::get).hasCauseInstanceOf(ManagedAgentException.class);
                }
            }
            assertThat(open()).containsEntry("cacheState", "live");
            assertThat(calls.get()).isEqualTo(4);
        }
    }

    @Test
    void lruKeepsRecentEntriesAndCapacityRejectionDoesNotInvalidateThem() {
        var first = open();
        for (int i = 0; i < 128; i++) {
            if (i == 127) {
                assertThat(open()).containsEntry("entryId", first.get("entryId"));
            }
            var owner = new Owner("tenant", "actor-" + i, OWNER.workspace());
            cache.read(owner, OPEN, "revision", "generation", () -> GIT, checks::incrementAndGet,
                    () -> Map.of("github", github("PUBLIC")));
        }
        slots.acquireUninterruptibly(2);
        try {
            assertThatThrownBy(() -> read(MANUAL, () -> github("PUBLIC"))).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getStatus()).isEqualTo(503));
            assertThat(open()).containsEntry("entryId", first.get("entryId"));
        } finally {
            slots.release(2);
        }
        assertThat(cache.read(new Owner("tenant", "actor-0", OWNER.workspace()), OPEN, "revision", "generation",
                () -> GIT, checks::incrementAndGet, () -> Map.of("github", github("PUBLIC"))))
                .containsEntry("cacheState", "live");
    }

    @Test
    void readerUsesVersionedWorkspaceCredentialsAndRechecksMountAndGrants() {
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
        var local = mock(LocalWorkspaceFiles.class);
        files.configureLocalFiles(local);
        var credential = new AtomicReference<>(new WorkspaceToken("test", "one"));
        when(local.supportsGitHubListCache(any(), any())).thenReturn(true);
        when(local.readGitHub(any(), any(), any())).thenAnswer(call -> {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            Map<String, Object> request = call.getArgument(2);
            var github = (Map<?, ?>) request.get("github");
            if ("listIdentity".equals(github.get("operation"))) {
                assertThat(github).isEqualTo(Map.of("protocolVersion", 1, "operation", "listIdentity"));
                return Map.of("github", Map.of("protocolVersion", 1, "kind", "ok", "key", GIT));
            }
            assertThat(github).isEqualTo(Map.of("protocolVersion", 1, "operation", "listVerified", "auth",
                    Map.of("mode", "token", "token", "test", "host", "github.com")));
            calls.incrementAndGet();
            return Map.of("github", github("PUBLIC"));
        });
        var selection = new WorkspaceSelection(workspace, ".");
        Supplier<Map<String, Object>> list = () -> files.list("tenant", "actor", selection, OPEN, true, 30, credential::get,
                () -> Map.of("protocolVersion", 1, "kind", "ok", "pullRequests", List.of(), "limit", 30, "truncated", false));
        var initial = list.get();
        assertThat(list.get()).containsEntry("entryId", initial.get("entryId")).containsEntry("cacheState", "fresh");
        credential.set(new WorkspaceToken("test", "two"));
        assertThat(list.get().get("entryId")).isNotEqualTo(initial.get("entryId"));
        jdbc.update("UPDATE ma_storage SET registration_revision = registration_revision + 1");
        assertThat(list.get()).containsEntry("cacheState", "live");
        credential.set(null);
        assertThat(list.get()).containsEntry("cacheState", "live").doesNotContainKey("entryId");
        credential.set(new WorkspaceToken("test", "three"));
        when(local.supportsGitHubListCache(any(), any())).thenReturn(false);
        assertThat(list.get()).doesNotContainKey("entryId");
        jdbc.update("DELETE FROM ma_workspace_access");
        assertThatThrownBy(list::get).isInstanceOf(ManagedAgentException.class);
        assertThat(calls.get()).isEqualTo(3);
    }

    @Test
    void failedInitialIdentityProbeFallsBackToLiveWithoutCaching() {
        var local = mock(LocalWorkspaceFiles.class);
        files.configureLocalFiles(local);
        when(local.supportsGitHubListCache(any(), any())).thenReturn(true);
        var probes = new AtomicInteger();
        when(local.readGitHub(any(), any(), any())).thenAnswer(call -> {
            Map<String, Object> request = call.getArgument(2);
            Map<?, ?> github = (Map<?, ?>) request.get("github");
            if ("listIdentity".equals(github.get("operation"))) {
                probes.incrementAndGet();
                throw new RuntimeBrokerException(409, "workspace_files_unsupported",
                        "Workspace file access requires an updated CLI.", false);
            }
            throw new AssertionError("listVerified must not run when identity probe failed");
        });
        var selection = new WorkspaceSelection(workspace, ".");
        Supplier<WorkspaceToken> credential = () -> new WorkspaceToken("test", "one");
        Supplier<Map<String, Object>> live = () -> Map.of("protocolVersion", 1, "kind", "not_a_repo");
        for (int i = 0; i < 2; i++) {
            assertThat(files.list("tenant", "actor", selection, OPEN, true, 30, credential, live))
                    .containsEntry("kind", "not_a_repo").doesNotContainKey("entryId");
        }
        assertThat(probes.get()).isEqualTo(2);
        assertThat(calls.get()).isZero();
    }

    @Test
    void remoteListFailureAfterSuccessfulProbeDoesNotFallBackToLive() {
        var local = mock(LocalWorkspaceFiles.class);
        files.configureLocalFiles(local);
        when(local.supportsGitHubListCache(any(), any())).thenReturn(true);
        when(local.readGitHub(any(), any(), any())).thenAnswer(call -> {
            Map<String, Object> request = call.getArgument(2);
            Map<?, ?> github = (Map<?, ?>) request.get("github");
            if ("listIdentity".equals(github.get("operation"))) {
                return Map.of("github", Map.of("protocolVersion", 1, "kind", "ok", "key", GIT));
            }
            throw new RuntimeBrokerException(502, "workspace_github_unavailable",
                    "Workspace GitHub operation failed.", true);
        });
        var selection = new WorkspaceSelection(workspace, ".");
        Supplier<WorkspaceToken> credential = () -> new WorkspaceToken("test", "one");
        AtomicInteger liveCalls = new AtomicInteger();
        Supplier<Map<String, Object>> live = () -> {
            liveCalls.incrementAndGet();
            return Map.of("protocolVersion", 1, "kind", "not_a_repo");
        };
        assertThatThrownBy(() -> files.list("tenant", "actor", selection, OPEN, true, 30, credential, live))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(liveCalls.get()).isZero();
    }
}
