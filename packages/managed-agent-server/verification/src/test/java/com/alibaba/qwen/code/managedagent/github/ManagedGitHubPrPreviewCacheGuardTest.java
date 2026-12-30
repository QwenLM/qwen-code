package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ManagedGitHubPrPreviewCacheGuardTest {
    private static final String SHA = "b".repeat(40);
    private static final String GIT_A = "1".repeat(64);

    private final WorkspaceGitHubExecutor executor = mock(WorkspaceGitHubExecutor.class);
    private final WorkspaceGitHubCredentialStore credentials = mock(WorkspaceGitHubCredentialStore.class);
    private final AtomicLong clock = new AtomicLong();
    private final AtomicReference<PreviewScope> currentScope = new AtomicReference<>(
            new PreviewScope("rev-1", GIT_A, "gen-1"));
    private ManagedGitHubPrPreviewCache cache;
    private ManagedGitHubPrPreview service;

    @BeforeEach
    void setup() {
        when(executor.supportsPreview()).thenReturn(true);
        cache = new ManagedGitHubPrPreviewCache();
        service = new ManagedGitHubPrPreview(true, true, executor, credentials, clock::get, cache);
        when(executor.verifyPreviewScope(any(), any(), any(), any())).thenAnswer(call -> currentScope.get());
        when(executor.preview(any(), any(), any(), any(), any(), any())).thenAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return checksResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC");
            }
            return summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC", "PR");
        });
    }

    private static PreviewResult summaryResult(PreviewScope scope, String repoId, String repoName,
            String vis, String title) {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("number", 7);
        row.put("headSha", SHA);
        row.put("title", title);
        row.put("url", "https://github.com/" + repoName + "/pull/7");
        row.put("author", "alice");
        row.put("isDraft", false);
        row.put("updatedAt", 1710000000000L);
        row.put("ci", Map.of("state", "unconfirmed"));
        return new PreviewResult(scope, Map.of(
                "protocolVersion", 1, "kind", "preview", "repositoryId", repoId,
                "repositoryName", repoName, "visibility", vis, "rows", List.of(row), "hasMore", false));
    }

    private static PreviewResult checksResult(PreviewScope scope, String repoId, String repoName, String vis) {
        return new PreviewResult(scope, Map.of(
                "protocolVersion", 1, "kind", "previewChecks", "repositoryId", repoId,
                "repositoryName", repoName, "visibility", vis, "number", 7, "headSha", SHA,
                "ci", Map.of("state", "confirmed", "value", "passing")));
    }

    private static Map<String, Object> negotiated(String ws, String cwd, String client, String mode) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("version", 1);
        body.put("workspaceId", ws);
        body.put("cwdRelative", cwd);
        body.put("clientId", client);
        body.put("summaryCacheMode", mode);
        return body;
    }

    private static Map<String, Object> detail(String ws, String cwd, String client, Object previewId) {
        return Map.of("version", 1, "workspaceId", ws, "cwdRelative", cwd, "clientId", client,
                "previewId", previewId, "number", 7, "headSha", SHA);
    }

    private static Throwable failureOf(Future<?> future) {
        try {
            future.get(5, TimeUnit.SECONDS);
            return null;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(interrupted);
        } catch (ExecutionException | TimeoutException failure) {
            return failure instanceof ExecutionException ? failure.getCause() : failure;
        }
    }

    private static void assertUnavailable(Throwable failure) {
        assertThat(failure).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
        });
    }

    private static void assertReadUnavailable(ThrowingCallable read) {
        assertThatThrownBy(read).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
        });
    }

    @Test
    void previewCacheRequiresBothSwitches() {
        for (boolean enabled : List.of(false, true)) {
            for (boolean approved : List.of(false, true)) {
                var preview = new ManagedGitHubPrPreview(true, enabled, approved, executor, credentials, clock::get);
                assertThat(preview.previewCacheAvailable()).isEqualTo(enabled && approved);
                var request = negotiated("ws", ".", "tab", "prefer");
                if (enabled && approved) {
                    assertThat(preview.read("t", "actorA", request, false)).containsEntry("fromCache", false);
                } else {
                    assertThatThrownBy(() -> preview.read("t", "actorA", request, false))
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(400);
                                assertThat(error.getCode()).isEqualTo("invalid_request");
                            });
                }
            }
        }
    }

    @Test
    void detailChecksScopeMismatchGuardFiresWhileHandlePresent() {
        var open = service.read("t", "actorA", negotiated("ws", ".", "tab", "prefer"), false);
        assertThat(service.activeHandles()).isOne();
        var changedScope = new PreviewScope("rev-other", GIT_A, "gen-1");
        doAnswer(call -> new PreviewResult(changedScope,
                checksResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC").github()))
                .when(executor).preview(any(), any(), any(), any(), any(), any());

        assertReadUnavailable(() -> service.read(
                "t", "actorA", detail("ws", ".", "tab", open.get("previewId")), true));
        assertThat(service.activeHandles()).isZero();
        assertThat(service.cacheSize()).isZero();
    }

    @Test
    void detailChecksRepositoryIdMismatchAloneInvalidatesProofAcrossActors() {
        var openA = service.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);
        var openB = service.read("t", "actorB", negotiated("ws", ".", "tab-b", "prefer"), false);
        assertThat(service.cacheSize()).isEqualTo(2);
        assertThat(service.activeHandles()).isEqualTo(2);

        doAnswer(call -> checksResult(currentScope.get(), "repo-other", "owner/repo", "PUBLIC"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());

        assertReadUnavailable(() -> service.read(
                "t", "actorA", detail("ws", ".", "tab-a", openA.get("previewId")), true));
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();
        assertReadUnavailable(() -> service.read(
                "t", "actorB", detail("ws", ".", "tab-b", openB.get("previewId")), true));
    }

    @Test
    void detailChecksRepositoryNameMismatchAloneInvalidatesProofAcrossActors() {
        var openA = service.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);
        var openB = service.read("t", "actorB", negotiated("ws", ".", "tab-b", "prefer"), false);
        assertThat(service.cacheSize()).isEqualTo(2);
        assertThat(service.activeHandles()).isEqualTo(2);

        doAnswer(call -> checksResult(currentScope.get(), "repo-1", "owner/other", "PUBLIC"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());

        assertReadUnavailable(() -> service.read(
                "t", "actorA", detail("ws", ".", "tab-a", openA.get("previewId")), true));
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();
        assertReadUnavailable(() -> service.read(
                "t", "actorB", detail("ws", ".", "tab-b", openB.get("previewId")), true));
    }

    @Test
    void summaryHasNewerConflictingEntryGuardFiresWithoutNewerHandleOrPendingDiscard() throws Exception {
        var cache = new ManagedGitHubPrPreviewCache();
        var preview = new ManagedGitHubPrPreview(true, true, executor, credentials, clock::get, cache);
        var scope = currentScope.get();
        var localScope = ManagedGitHubPrPreviewCache.localScopeKey("t", "actorA", "ws", ".", scope);
        @SuppressWarnings("unchecked")
        var rows = (List<Map<String, Object>>) summaryResult(scope, "repo-new", "owner/repo", "PUBLIC", "Newer")
                .github().get("rows");
        long now = clock.get();
        var newer = ManagedGitHubPrPreviewCache.createEntry(localScope, scope, "repo-new", "owner/repo",
                rows, Map.of(7, SHA), false, now, now + TimeUnit.SECONDS.toNanos(60), 1L, 1L, 500L);
        var putTicket = cache.captureEpoch("t", "actorA", "ws");
        assertThat(cache.put(newer, putTicket, now)).isTrue();
        cache.releaseTicket(putTicket);

        var observer = cache.captureEpoch("t", "observer", "ws");
        assertThat(cache.size()).isOne();
        try {
            assertReadUnavailable(() -> preview.read(
                    "t", "actorA", negotiated("ws", ".", "tab-refresh", "refresh"), false));
            assertThat(preview.activeHandles()).isZero();
            assertThat(cache.size()).isOne();
            assertThat(cache.epochBucketCount()).isZero();
        } finally {
            cache.releaseTicket(observer);
        }
        assertThat(cache.epochBucketCount()).isZero();
    }

    @Test
    void expiredHandlePrivateProofInvalidationRunsBeforeExpiryAndDeadlineChecks() {
        var handleA = service.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);
        var handleB = service.read("t", "actorB", negotiated("ws", ".", "tab-b", "prefer"), false);
        assertThat(service.cacheSize()).isEqualTo(2);
        assertThat(service.activeHandles()).isEqualTo(2);

        doAnswer(call -> {
            clock.set(TimeUnit.SECONDS.toNanos(61));
            return checksResult(currentScope.get(), "repo-1", "owner/repo", "PRIVATE");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        assertReadUnavailable(() -> service.read(
                "t", "actorA", detail("ws", ".", "tab-a", handleA.get("previewId")), true));
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();
        assertReadUnavailable(() -> service.read(
                "t", "actorB", detail("ws", ".", "tab-b", handleB.get("previewId")), true));
    }

    @Test
    void detailChecksRotationEpochFenceFiresWhileHandleAndScopeMatch() {
        var cache = new ManagedGitHubPrPreviewCache();
        var preview = new ManagedGitHubPrPreview(true, true, executor, credentials, clock::get, cache);
        var open = preview.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);
        assertThat(preview.activeHandles()).isOne();

        var postTicket = cache.captureEpoch("t", "actorB", "ws");
        var boundPost = cache.bindCredentialGeneration(postTicket, "gen-2", 10L);
        try {
            assertThat(cache.isRotationEpochUnchanged(boundPost)).isTrue();
            assertThatThrownBy(() -> preview.read(
                    "t", "actorA", detail("ws", ".", "tab-a", open.get("previewId")), true))
                    .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                        assertThat(e.getStatus()).isEqualTo(409);
                        assertThat(e.getCode()).isEqualTo("github_preview_unavailable");
                    });
            assertThat(cache.isRotationEpochUnchanged(boundPost)).isTrue();
        } finally {
            cache.releaseTicket(postTicket);
        }
    }

    @Test
    void detailChecksWorkspaceRotationEpochArmFiresWhileHandleAndScopeMatch() throws Exception {
        var open = service.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);
        assertThat(service.activeHandles()).isOne();

        var detailEntered = new CountDownLatch(1);
        var releaseDetail = new CountDownLatch(1);
        var detailReleaseOk = new AtomicBoolean();
        doAnswer(call -> {
            detailEntered.countDown();
            detailReleaseOk.set(releaseDetail.await(5, TimeUnit.SECONDS));
            return checksResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        var preTicket = cache.captureEpoch("t", "actorB", "ws");
        var boundPre = cache.withCredentialGeneration(preTicket, currentScope.get().credentialGeneration());
        Throwable detailFailure;
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> detailFuture = pool.submit(() -> service.read(
                    "t", "actorA", detail("ws", ".", "tab-a", open.get("previewId")), true));
            try {
                assertThat(detailEntered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThat(cache.isRotationEpochUnchanged(boundPre)).isTrue();
                // Actor-null revocation bumps workspaceRotationEpochs without removing the handle map entry.
                cache.revokeWorkspace("t", null, "ws");
                assertThat(cache.isRotationEpochUnchanged(boundPre)).isFalse();
            } finally {
                releaseDetail.countDown();
            }
            detailFailure = failureOf(detailFuture);
        } finally {
            releaseDetail.countDown();
        }
        assertThat(detailReleaseOk).isTrue();
        assertUnavailable(detailFailure);
        assertThat(service.activeHandles()).isZero();
        cache.releaseTicket(preTicket);
        assertThat(cache.epochBucketCount()).isZero();
    }

    @Test
    void detailChecksActorRotationEpochArmFiresWhileHandleAndScopeMatch() throws Exception {
        var open = service.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);
        assertThat(service.activeHandles()).isOne();

        var detailEntered = new CountDownLatch(1);
        var releaseDetail = new CountDownLatch(1);
        var detailReleaseOk = new AtomicBoolean();
        doAnswer(call -> {
            detailEntered.countDown();
            detailReleaseOk.set(releaseDetail.await(5, TimeUnit.SECONDS));
            return checksResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        Throwable detailFailure;
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> detailFuture = pool.submit(() -> service.read(
                    "t", "actorA", detail("ws", ".", "tab-a", open.get("previewId")), true));
            try {
                assertThat(detailEntered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThat(service.activeHandles()).isOne();
                cache.revokeWorkspace("t", "actorA", "ws");
            } finally {
                releaseDetail.countDown();
            }
            detailFailure = failureOf(detailFuture);
        } finally {
            releaseDetail.countDown();
        }
        assertThat(detailReleaseOk).isTrue();
        assertUnavailable(detailFailure);
        assertThat(service.activeHandles()).isZero();
        assertThat(cache.epochBucketCount()).isZero();
    }

    @Test
    void cacheIdentityChangeEpochBumpIsIsolatedFromRotationEpochAndPendingDiscard() {
        var rawCache = new ManagedGitHubPrPreviewCache();
        var scope = currentScope.get();
        var localScope = ManagedGitHubPrPreviewCache.localScopeKey("t", "actorA", "ws", ".", scope);
        var e1 = ManagedGitHubPrPreviewCache.createEntry(localScope, scope, "repo-1", "owner/repo",
                List.of(), Map.of(), false, 0L, TimeUnit.SECONDS.toNanos(60), 1L, 1L, 1L);

        var tPut = rawCache.captureEpoch("t", "actorA", "ws");
        assertThat(rawCache.put(e1, tPut, 0L)).isTrue();
        rawCache.releaseTicket(tPut);

        var oldTicket = rawCache.captureEpoch("t", "actorB", "ws");
        rawCache.evictConflictingOlderEntries(localScope, "repo-2", "owner/repo", 5L, 0L);
        assertThat(rawCache.size()).isZero();
        assertThat(rawCache.isEpochUnchanged(oldTicket)).isFalse();
        assertThat(rawCache.isRotationEpochUnchanged(oldTicket)).isTrue();
        rawCache.releaseTicket(oldTicket);
        assertThat(rawCache.epochBucketCount()).isZero();

        var tPut2 = rawCache.captureEpoch("t", "actorA", "ws");
        assertThat(rawCache.put(e1, tPut2, 0L)).isTrue();
        rawCache.releaseTicket(tPut2);
        var oldTicket2 = rawCache.captureEpoch("t", "actorB", "ws");
        var localScopeRepo2 = ManagedGitHubPrPreviewCache.localScopeKey("t", "actorA", "ws", ".", scope);
        var e2 = ManagedGitHubPrPreviewCache.createEntry(localScopeRepo2, scope, "repo-2", "owner/repo",
                List.of(), Map.of(), false, 0L, TimeUnit.SECONDS.toNanos(60), 1L, 1L, 5L);
        var tPut3 = rawCache.captureEpoch("t", "actorA", "ws");
        assertThat(rawCache.put(e2, tPut3, 0L)).isTrue();
        assertThat(rawCache.isEpochUnchanged(oldTicket2)).isFalse();
        assertThat(rawCache.isRotationEpochUnchanged(oldTicket2)).isTrue();
        rawCache.releaseTicket(tPut3);
        rawCache.releaseTicket(oldTicket2);
        assertThat(rawCache.epochBucketCount()).isZero();
    }

    @Test
    void summaryNewerHandleGuardRejectsOlderColdFillWithoutNewerCacheEntryOrEpochBump() throws Exception {
        var oldEntered = new CountDownLatch(1);
        var releaseOld = new CountDownLatch(1);
        var oldReleaseOk = new AtomicBoolean();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return checksResult(currentScope.get(), "repo-2", "owner/repo", "PUBLIC");
            }
            if ("actorA".equals(call.getArgument(1))) {
                oldEntered.countDown();
                oldReleaseOk.set(releaseOld.await(5, TimeUnit.SECONDS));
                return summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC", "StaleRepo1");
            }
            return summaryResult(currentScope.get(), "repo-2", "owner/repo", "PUBLIC", "FreshRepo2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        Map<String, Object> legacyNew = Map.of("version", 1, "workspaceId", "ws",
                "cwdRelative", ".", "clientId", "tab-new");
        Map<String, Object> newerOpen;
        var observer = cache.captureEpoch("t", "observer", "ws");
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> oldFuture = pool.submit(() -> service.read(
                    "t", "actorA", negotiated("ws", ".", "tab-old", "refresh"), false));
            Throwable oldFailure;
            try {
                assertThat(oldEntered.await(5, TimeUnit.SECONDS)).isTrue();
                newerOpen = service.read("t", "actorB", legacyNew, false);
                assertThat(service.cacheSize()).isZero();
                assertThat(service.activeHandles()).isOne();
            } finally {
                releaseOld.countDown();
            }
            oldFailure = failureOf(oldFuture);
            assertThat(oldReleaseOk).isTrue();
            assertUnavailable(oldFailure);
            assertThat(service.activeHandles()).isOne();
            assertThat(service.cacheSize()).isZero();
            assertThat(cache.epochBucketCount()).isZero();
        } finally {
            releaseOld.countDown();
            cache.releaseTicket(observer);
        }
        assertThat(cache.epochBucketCount()).isZero();
        assertThat(service.read("t", "actorB", detail("ws", ".", "tab-new", newerOpen.get("previewId")), true))
                .containsEntry("kind", "previewChecks");
    }

    @Test
    void preferHitFirstSupersededCheckEvictsStaleCandidateAndFallsThroughToLiveRead() throws Exception {
        var cache = new ManagedGitHubPrPreviewCache();
        var preview = new ManagedGitHubPrPreview(true, true, executor, credentials, clock::get, cache);
        var scope = currentScope.get();
        Map<String, Object> legacyMap = Map.of("version", 1, "workspaceId", "ws",
                "cwdRelative", ".", "clientId", "tab-leg");
        doAnswer(call -> summaryResult(scope, "repo-2", "owner/repo", "PUBLIC", "Repo2"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        preview.read("t", "actorA", legacyMap, false);
        assertThat(preview.activeHandles()).isOne();

        var localScope = ManagedGitHubPrPreviewCache.localScopeKey("t", "actorA", "ws", ".", scope);
        @SuppressWarnings("unchecked")
        var oldRows = (List<Map<String, Object>>) summaryResult(scope, "repo-1", "owner/repo", "PUBLIC", "OldRepo1")
                .github().get("rows");
        long now = clock.get();
        var oldEntry = ManagedGitHubPrPreviewCache.createEntry(localScope, scope, "repo-1", "owner/repo",
                oldRows, Map.of(7, SHA), false, now, now + TimeUnit.SECONDS.toNanos(60), 1L, 1L, 0L);
        var putTicket = cache.captureEpoch("t", "actorA", "ws");
        assertThat(cache.put(oldEntry, putTicket, now)).isTrue();
        cache.releaseTicket(putTicket);
        assertThat(cache.size()).isOne();

        var liveCalls = new AtomicInteger();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return checksResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC");
            }
            liveCalls.incrementAndGet();
            return summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC",
                    "fresh after superseded fallthrough");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        var result = preview.read("t", "actorA", negotiated("ws", ".", "tab-prefer", "prefer"), false);
        assertThat(result).containsEntry("fromCache", false);
        assertThat(result.get("previewId")).isNotNull();
        @SuppressWarnings("unchecked")
        var rows = (List<Map<String, Object>>) result.get("rows");
        assertThat(rows.getFirst().get("title")).isEqualTo("fresh after superseded fallthrough");
        assertThat(liveCalls.get()).isOne();
        assertThat(cache.size()).isOne();
        assertThat(preview.activeHandles()).isOne();
        assertThat(cache.epochBucketCount()).isZero();
    }

    @Test
    void workspaceDeniedRemovesEarlierPendingSummariesWithoutEpochFence() throws Exception {
        var noCache = new ManagedGitHubPrPreview(true, false, false, executor, credentials, clock::get);
        var earlierEntered = new CountDownLatch(1);
        var releaseEarlier = new CountDownLatch(1);
        var earlierReleaseOk = new AtomicBoolean();
        var calls = new AtomicInteger();
        doAnswer(call -> {
            if (calls.incrementAndGet() == 1) {
                earlierEntered.countDown();
                earlierReleaseOk.set(releaseEarlier.await(5, TimeUnit.SECONDS));
                return summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC", "Earlier");
            }
            throw new ManagedAgentException(403, "workspace_forbidden", "Forbidden");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        Map<String, Object> legacyBody = Map.of("version", 1, "workspaceId", "ws",
                "cwdRelative", ".", "clientId", "tab-denied");
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> earlier = pool.submit(() -> noCache.read("t", "actorA", legacyBody, false));
            Throwable earlierFailure;
            try {
                assertThat(earlierEntered.await(5, TimeUnit.SECONDS)).isTrue();
                assertReadUnavailable(() -> noCache.read("t", "actorA",
                        Map.of("version", 1, "workspaceId", "ws", "cwdRelative", ".", "clientId", "tab-fail"),
                        false));
            } finally {
                releaseEarlier.countDown();
            }
            earlierFailure = failureOf(earlier);
            assertThat(earlierReleaseOk).isTrue();
            assertUnavailable(earlierFailure);
        }
        assertThat(noCache.activeHandles()).isZero();
    }
}
