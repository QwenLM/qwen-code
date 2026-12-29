package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScopeChangedException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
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

class ManagedGitHubPrPreviewCacheEdgeCasesTest {
    private static final String SHA = "c".repeat(40);
    private static final String GIT_A = "1".repeat(64);
    private static final String GIT_SUB = "2".repeat(64);

    private final WorkspaceGitHubExecutor executor = mock(WorkspaceGitHubExecutor.class);
    private final WorkspaceGitHubCredentialStore credentials = mock(WorkspaceGitHubCredentialStore.class);
    private final AtomicLong clock = new AtomicLong();
    private final AtomicReference<PreviewScope> currentScope = new AtomicReference<>(
            new PreviewScope("rev-1", GIT_A, "1:hash1"));
    private final ManagedGitHubPrPreviewCache cache = new ManagedGitHubPrPreviewCache();
    private ManagedGitHubPrPreview service;

    @BeforeEach
    void setup() {
        when(executor.supportsPreview()).thenReturn(true);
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
        row.put("number", 9);
        row.put("headSha", SHA);
        row.put("title", title);
        row.put("url", "https://github.com/" + repoName + "/pull/9");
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
                "repositoryName", repoName, "visibility", vis, "number", 9, "headSha", SHA,
                "ci", Map.of("state", "confirmed", "value", "passing")));
    }

    private static Map<String, Object> legacy(String ws, String cwd, String client) {
        return Map.of("version", 1, "workspaceId", ws, "cwdRelative", cwd, "clientId", client);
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
                "previewId", previewId, "number", 9, "headSha", SHA);
    }

    @Test
    void preferOpenAfterCrossReplicaCredRotationSucceedsFencesOldReadAndRevokesPrivateOnFallthrough()
            throws Exception {
        var cred1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        currentScope.set(cred1);

        var oldOpen = service.read("t", "actorA", negotiated("ws", ".", "tab-1", "prefer"), false);
        assertThat(oldOpen).containsEntry("fromCache", false);
        assertThat(service.cacheSize()).isOne();

        // 1a. Single-threaded cross-replica cred-1 -> cred-2 without calling preview.revoke()
        var observer1a = cache.captureEpoch("t", "observer", "ws");
        currentScope.set(cred2);
        var rotatedOpen = service.read("t", "actorA", negotiated("ws", ".", "tab-2", "prefer"), false);
        assertThat(rotatedOpen).containsEntry("fromCache", false);
        assertThat(service.cacheSize()).isOne();
        assertThat(service.activeHandles()).isOne();
        assertThat(service.epochBucketCount()).isZero();
        cache.releaseTicket(observer1a);
        assertThat(service.epochBucketCount()).isZero();
        assertThatThrownBy(() -> service.read("t", "actorA", detail("ws", ".", "tab-1", oldOpen.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(service.read("t", "actorA", negotiated("ws", ".", "tab-3", "prefer"), false))
                .containsEntry("fromCache", true);

        // 1b. Concurrent pre-rotation cred-1 read is fenced while cred-2 prefer open succeeds
        var concurrentCache = new ManagedGitHubPrPreviewCache();
        var svcConcurrent = new ManagedGitHubPrPreview(true, true, executor, credentials, clock::get, concurrentCache);
        var observer1b = concurrentCache.captureEpoch("t", "observer", "ws");
        currentScope.set(cred1);
        svcConcurrent.read("t", "actorA", negotiated("ws", ".", "tab-init", "prefer"), false);

        var oldEntered = new CountDownLatch(1);
        var releaseOld = new CountDownLatch(1);
        var releaseOldOk = new AtomicBoolean();
        doAnswer(call -> {
            if ("actorOld".equals(call.getArgument(1))) {
                oldEntered.countDown();
                releaseOldOk.set(releaseOld.await(5, TimeUnit.SECONDS));
                return summaryResult(cred1, "repo-1", "owner/repo", "PUBLIC", "StaleCred1");
            }
            return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "FreshCred2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> oldCred1Read = pool.submit(
                    () -> svcConcurrent.read("t", "actorOld", negotiated("ws", ".", "tab-old", "refresh"), false));
            try {
                assertThat(oldEntered.await(5, TimeUnit.SECONDS)).isTrue();
                currentScope.set(cred2);
                var cred2Open = svcConcurrent.read(
                        "t", "actorA", negotiated("ws", ".", "tab-new", "prefer"), false);
                assertThat(cred2Open).containsEntry("fromCache", false);
            } finally {
                releaseOld.countDown();
            }
            assertThatThrownBy(() -> oldCred1Read.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(svcConcurrent.cacheSize()).isOne();
            assertThat(svcConcurrent.read("t", "actorA", negotiated("ws", ".", "tab-hit", "prefer"), false))
                    .containsEntry("fromCache", true);
            assertThat(concurrentCache.epochBucketCount()).isZero();
            concurrentCache.releaseTicket(observer1b);
            assertThat(svcConcurrent.epochBucketCount()).isZero();
            assertThat(releaseOldOk.get()).isTrue();
        }

        // 1c. Fall-through live call after self-triggered cred-1 -> cred-2 bump hits PRIVATE and still revokes sibling
        var svcPrivate = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        currentScope.set(cred1);
        doAnswer(call -> summaryResult(cred1, "repo-1", "owner/repo", "PUBLIC", "Cred1"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        svcPrivate.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);

        var fallthroughEntered = new CountDownLatch(1);
        var releaseFallthrough = new CountDownLatch(1);
        var releaseFallthroughOk = new AtomicBoolean();
        doAnswer(call -> {
            if ("actorA".equals(call.getArgument(1))) {
                fallthroughEntered.countDown();
                releaseFallthroughOk.set(releaseFallthrough.await(5, TimeUnit.SECONDS));
                return summaryResult(cred2, "repo-1", "owner/repo", "PRIVATE", "PrivateAfterRotation");
            }
            return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "SiblingCred2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        currentScope.set(cred2);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> actorAPrefer = pool.submit(
                    () -> svcPrivate.read("t", "actorA", negotiated("ws", ".", "tab-a2", "prefer"), false));
            Map<String, Object> siblingCred2;
            try {
                assertThat(fallthroughEntered.await(5, TimeUnit.SECONDS)).isTrue();
                siblingCred2 = svcPrivate.read(
                        "t", "actorB", negotiated("ws", "packages/sub", "tab-b", "prefer"), false);
                assertThat(siblingCred2).containsEntry("fromCache", false);
                assertThat(svcPrivate.cacheSize()).isOne();
            } finally {
                releaseFallthrough.countDown();
            }
            assertThatThrownBy(() -> actorAPrefer.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(svcPrivate.cacheSize()).isZero();
            assertThat(svcPrivate.activeHandles()).isZero();
            assertThat(svcPrivate.epochBucketCount()).isZero();
            assertThatThrownBy(() -> svcPrivate.read(
                    "t", "actorB", detail("ws", "packages/sub", "tab-b", siblingCred2.get("previewId")), true))
                    .isInstanceOf(ManagedAgentException.class);
            assertThat(releaseFallthroughOk.get()).isTrue();
        }
    }

    @Test
    void legacySummaryFencedByConcurrentPrivatePreviewChecksAndCredentialRotationAcrossCwds() throws Exception {
        // 2a. Concurrent previewChecks observing PRIVATE fences in-flight legacy 4-key summary on sibling cwd
        var openA = service.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);

        var legacyEntered = new CountDownLatch(1);
        var releaseLegacy = new CountDownLatch(1);
        var releaseLegacyOk = new AtomicBoolean();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return checksResult(currentScope.get(), "repo-1", "owner/repo", "PRIVATE");
            }
            legacyEntered.countDown();
            releaseLegacyOk.set(releaseLegacy.await(5, TimeUnit.SECONDS));
            return summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC", "StaleLegacy");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> legacySub = pool.submit(
                    () -> service.read("t", "actorB", legacy("ws", "packages/sub", "legacy-tab"), false));
            try {
                assertThat(legacyEntered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThatThrownBy(() -> service.read(
                        "t", "actorA", detail("ws", ".", "tab-a", openA.get("previewId")), true))
                        .isInstanceOf(ManagedAgentException.class);
            } finally {
                releaseLegacy.countDown();
            }
            assertThatThrownBy(() -> legacySub.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseLegacyOk.get()).isTrue();
        }
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();
        assertThat(service.epochBucketCount()).isZero();

        // 2b. Credential rotation detected on "." discards earlier pending summary on sibling cwd
        var svcRot = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        var cred1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        doAnswer(call -> summaryResult(cred1, "repo-1", "owner/repo", "PUBLIC", "Cred1"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        svcRot.read("t", "actorA", legacy("ws", ".", "tab-init"), false);

        var siblingPendingEntered = new CountDownLatch(1);
        var releaseSiblingPending = new CountDownLatch(1);
        var releaseSiblingPendingOk = new AtomicBoolean();
        doAnswer(call -> {
            WorkspaceSelection sel = call.getArgument(2);
            if ("packages/sub".equals(sel.cwdRelative())) {
                siblingPendingEntered.countDown();
                releaseSiblingPendingOk.set(releaseSiblingPending.await(5, TimeUnit.SECONDS));
                return summaryResult(cred1, "repo-1", "owner/repo", "PUBLIC", "StaleSub");
            }
            return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "RotatedRoot");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> staleSibling = pool.submit(
                    () -> svcRot.read("t", "actorB", legacy("ws", "packages/sub", "tab-sub"), false));
            try {
                assertThat(siblingPendingEntered.await(5, TimeUnit.SECONDS)).isTrue();
                var rotated = svcRot.read("t", "actorA", legacy("ws", ".", "tab-root"), false);
                assertThat(rotated).containsEntry("kind", "preview");
            } finally {
                releaseSiblingPending.countDown();
            }
            assertThatThrownBy(() -> staleSibling.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseSiblingPendingOk.get()).isTrue();
        }
        assertThat(svcRot.activeHandles()).isOne();
        assertThat(svcRot.epochBucketCount()).isZero();
    }

    @Test
    void applyFailurePreservesScopeActorForCrossActorFallbackAndPreservesActorBRevisionUpdate() throws Exception {
        // 3a. actorB caches repo-1 (rev-B, gen=1); actorA gen=2 (observedScope=null) races with actorA gen=3 (rev-A),
        // then gen=2 fails with SCOPE_CHANGED adopting actorB's scope -> actorA gen=3 MUST be evicted.
        var scopeA = new PreviewScope("rev-A", GIT_A, "1:hash1");
        var scopeB1 = new PreviewScope("rev-B1", GIT_A, "1:hash1");
        var scopeB2 = new PreviewScope("rev-B2", GIT_A, "1:hash1");

        doAnswer(call -> summaryResult(scopeB1, "repo-1", "owner/repo", "PUBLIC", "ActorB"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        service.read("t", "actorB", negotiated("ws", ".", "tab-b", "prefer"), false);
        assertThat(service.cacheSize()).isOne();

        var actorA2Entered = new CountDownLatch(1);
        var releaseActorA2 = new CountDownLatch(1);
        var actorACalls = new AtomicInteger();
        var releaseActorA2Ok = new AtomicBoolean();
        doAnswer(call -> {
            if ("actorA".equals(call.getArgument(1)) && actorACalls.incrementAndGet() == 1) {
                actorA2Entered.countDown();
                releaseActorA2Ok.set(releaseActorA2.await(5, TimeUnit.SECONDS));
                throw new ManagedAgentException(409, "workspace_file_scope_changed", "Worker previewScopeChanged");
            }
            return summaryResult(scopeA, "repo-1", "owner/repo", "PUBLIC", "ActorA3");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> actorA2 = pool.submit(
                    () -> service.read("t", "actorA", negotiated("ws", ".", "tab-a1", "prefer"), false));
            try {
                assertThat(actorA2Entered.await(5, TimeUnit.SECONDS)).isTrue();
                var actorA3 = service.read("t", "actorA", negotiated("ws", ".", "tab-a2", "prefer"), false);
                assertThat(actorA3).containsEntry("fromCache", false);
                assertThat(service.cacheSize()).isEqualTo(2);
            } finally {
                releaseActorA2.countDown();
            }
            assertThatThrownBy(() -> actorA2.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseActorA2Ok.get()).isTrue();
        }
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();

        // 3b. Same-cwd scopeActor preservation: actorB's rev-B2 preserved while actorA's rev-A evicted
        assertThat(ManagedGitHubPrPreviewCache.matchesObservedInvalidation(
                false, false, "actorB", ".", "repo-1", "owner/repo", scopeB2, 3,
                "actorB", ".", "repo-1", "owner/repo", scopeB1, 2)).isFalse();
        assertThat(ManagedGitHubPrPreviewCache.matchesObservedInvalidation(
                false, false, "actorA", ".", "repo-1", "owner/repo", scopeA, 3,
                "actorB", ".", "repo-1", "owner/repo", scopeB1, 2)).isTrue();
    }

    @Test
    void monorepoDifferentCwdDistinctGitIdentityAndRevisionEvictsSameRepoWhilePreservingNewCredOrRepo()
            throws Exception {
        var rootScope = new PreviewScope("rev-root", GIT_A, "1:hash1");
        var subScopeCred1 = new PreviewScope("rev-sub", GIT_SUB, "1:hash1");
        var subScopeCred2 = new PreviewScope("rev-sub", GIT_SUB, "2:hash2");

        doAnswer(call -> {
            WorkspaceSelection sel = call.getArgument(2);
            return summaryResult(".".equals(sel.cwdRelative()) ? rootScope : subScopeCred1,
                    "repo-1", "owner/repo", "PUBLIC", "Mono");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());
        var rootOpen = service.read("t", "actorA", negotiated("ws", ".", "tab-root", "prefer"), false);

        var checksEntered = new CountDownLatch(1);
        var releaseChecks = new CountDownLatch(1);
        var releaseChecksOk = new AtomicBoolean();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                checksEntered.countDown();
                releaseChecksOk.set(releaseChecks.await(5, TimeUnit.SECONDS));
                throw new PreviewScopeChangedException(rootScope, true);
            }
            return summaryResult(subScopeCred1, "repo-1", "owner/repo", "PUBLIC", "Sub");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> rootCheck = pool.submit(
                    () -> service.read("t", "actorA", detail("ws", ".", "tab-root", rootOpen.get("previewId")), true));
            try {
                assertThat(checksEntered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThat(service.read("t", "actorA", negotiated("ws", "packages/sub", "tab-sub", "prefer"), false))
                        .containsEntry("fromCache", false);
                assertThat(service.cacheSize()).isEqualTo(2);
            } finally {
                releaseChecks.countDown();
            }
            assertThatThrownBy(() -> rootCheck.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseChecksOk.get()).isTrue();
        }
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();

        // Companion: monorepo sub with cred-2 or replacement repo-2 MUST be preserved on root SCOPE_CHANGED
        assertThat(ManagedGitHubPrPreviewCache.matchesObservedInvalidation(
                false, true, "actorA", "packages/sub", "repo-1", "owner/repo", subScopeCred2, 2,
                "actorA", ".", "repo-1", "owner/repo", rootScope, 1)).isFalse();
        assertThat(ManagedGitHubPrPreviewCache.matchesObservedInvalidation(
                false, true, "actorA", "packages/sub", "repo-2", "owner/repo", subScopeCred1, 2,
                "actorA", ".", "repo-1", "owner/repo", rootScope, 1)).isFalse();
    }

    @Test
    void coldPreviewScopeChangedExceptionPreservesScopeAndRevokesSiblingSubdirSameCred()
            throws Exception {
        var rootScope = new PreviewScope("rev-root", GIT_A, "1:hash1");

        // 2a. Cold R1 (gen=1, ".") races with R2 (gen=2, ".", repo-1); R1 fails with PreviewScopeChangedException
        var r1Entered = new CountDownLatch(1);
        var releaseR1 = new CountDownLatch(1);
        var calls = new AtomicInteger();
        var releaseR1Ok = new AtomicBoolean();
        doAnswer(call -> {
            if (calls.incrementAndGet() == 1) {
                r1Entered.countDown();
                releaseR1Ok.set(releaseR1.await(5, TimeUnit.SECONDS));
                throw new PreviewScopeChangedException(rootScope, true);
            }
            return summaryResult(rootScope, "repo-1", "owner/repo", "PUBLIC", "ConcurrentR2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> r1 = pool.submit(
                    () -> service.read("t", "actorA", negotiated("ws", ".", "tab-1", "prefer"), false));
            try {
                assertThat(r1Entered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThat(service.read("t", "actorB", negotiated("ws", ".", "tab-2", "prefer"), false))
                        .containsEntry("fromCache", false);
                assertThat(service.cacheSize()).isOne();
            } finally {
                releaseR1.countDown();
            }
            assertThatThrownBy(() -> r1.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseR1Ok.get()).isTrue();
        }
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();

        // 2b. Cold previewScopeChanged (remoteProofRejected=true, matchRepoId=null) on first-ever sibling subdir
        // packages/a evicts cached E_b & H_b on packages/b (same cred-1) so subsequent prefer performs a live read,
        // while preserving post-rotation cred-2 on packages/b and keeping observedRepoId!=null matching precise.
        var svcSibling = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        var scopeACred1 = new PreviewScope("rev-a", GIT_A, "1:hash1");
        var scopeBCred1 = new PreviewScope("rev-b", GIT_SUB, "1:hash1");
        var scopeBCred2 = new PreviewScope("rev-b", GIT_SUB, "2:hash2");
        var bReads = new AtomicInteger();
        doAnswer(call -> {
            WorkspaceSelection sel = call.getArgument(2);
            if ("packages/b".equals(sel.cwdRelative())) {
                bReads.incrementAndGet();
                return summaryResult(scopeBCred1, "repo-1", "owner/repo", "PUBLIC", "SubB");
            }
            throw new PreviewScopeChangedException(scopeACred1, true);
        }).when(executor).preview(any(), any(), any(), any(), any(), any());
        var hB = svcSibling.read("t", "actorA", negotiated("ws", "packages/b", "tab-b", "prefer"), false);
        assertThat(svcSibling.cacheSize()).isOne();
        assertThat(svcSibling.activeHandles()).isOne();

        assertThatThrownBy(() -> svcSibling.read("t", "actorA", negotiated("ws", "packages/a", "tab-a", "prefer"), false))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(svcSibling.cacheSize()).isZero();
        assertThat(svcSibling.activeHandles()).isZero();
        assertThatThrownBy(() -> svcSibling.read(
                "t", "actorA", detail("ws", "packages/b", "tab-b", hB.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
        var rereadB = svcSibling.read("t", "actorA", negotiated("ws", "packages/b", "tab-b2", "prefer"), false);
        assertThat(rereadB).containsEntry("fromCache", false);
        assertThat(bReads).hasValue(2);

        // Post-rotation cred-2 on packages/b is preserved when packages/a fails with cred-1 remoteProofRejected
        var svcCred2 = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        doAnswer(call -> {
            WorkspaceSelection sel = call.getArgument(2);
            if ("packages/b".equals(sel.cwdRelative())) {
                return summaryResult(scopeBCred2, "repo-1", "owner/repo", "PUBLIC", "SubBCred2");
            }
            throw new PreviewScopeChangedException(scopeACred1, true);
        }).when(executor).preview(any(), any(), any(), any(), any(), any());
        doAnswer(call -> scopeBCred2).when(executor).verifyPreviewScope(any(), any(), any(), any());
        svcCred2.read("t", "actorA", negotiated("ws", "packages/b", "tab-b", "prefer"), false);
        assertThatThrownBy(() -> svcCred2.read("t", "actorA", negotiated("ws", "packages/a", "tab-a", "prefer"), false))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(svcCred2.cacheSize()).isOne();
        assertThat(svcCred2.read("t", "actorA", negotiated("ws", "packages/b", "tab-b2", "prefer"), false))
                .containsEntry("fromCache", true);

        // When observedRepoId != null, unrelated repo-b on packages/b is NOT evicted by packages/a repo-a failure
        assertThat(ManagedGitHubPrPreviewCache.matchesObservedInvalidation(
                false, true, "actorA", "packages/b", "repo-b", "owner/repo-b", scopeBCred1, 1,
                "actorA", "packages/a", "repo-a", "owner/repo-a", scopeACred1, 2)).isFalse();
    }

    @Test
    void summaryAtHandleCapStillEvictsStaleCacheEntriesBeforeThrowing409() throws Exception {
        var cred1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        currentScope.set(cred1);
        var h0 = service.read("t", "actorA", negotiated("ws-target", ".", "tab-0", "prefer"), false);
        assertThat(service.cacheSize()).isOne();

        // Drop h0 via transient busy previewChecks while preserving E1 in cache
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                throw new ManagedAgentException(503, "workspace_files_busy", "Busy");
            }
            return summaryResult(cred1, "repo-1", "owner/repo", "PUBLIC", "Filler");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());
        assertThatThrownBy(() -> service.read("t", "actorA", detail("ws-target", ".", "tab-0", h0.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(service.activeHandles()).isZero();
        assertThat(service.cacheSize()).isOne();

        for (int i = 1; i <= 127; i++) {
            service.read("t", "actorA", legacy("ws-fill-" + i, ".", "tab-" + i), false);
        }
        assertThat(service.activeHandles()).isEqualTo(127);

        var r2Entered = new CountDownLatch(1);
        var releaseR2 = new CountDownLatch(1);
        var releaseR2Ok = new AtomicBoolean();
        doAnswer(call -> {
            WorkspaceSelection sel = call.getArgument(2);
            if ("ws-target".equals(sel.workspaceId())) {
                r2Entered.countDown();
                releaseR2Ok.set(releaseR2.await(5, TimeUnit.SECONDS));
                return summaryResult(cred2, "repo-2", "owner/repo", "PUBLIC", "ReplacedAtCap");
            }
            return summaryResult(cred1, "repo-fill", "owner/fill", "PUBLIC", "Fill128");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> r2 = pool.submit(
                    () -> service.read("t", "actorB", negotiated("ws-target", ".", "tab-new", "refresh"), false));
            try {
                assertThat(r2Entered.await(5, TimeUnit.SECONDS)).isTrue();
                service.read("t", "actorA", legacy("ws-fill-128", ".", "tab-128"), false);
                assertThat(service.activeHandles()).isEqualTo(128);
            } finally {
                releaseR2.countDown();
            }
            assertThatThrownBy(() -> r2.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseR2Ok.get()).isTrue();
        }
        assertThat(service.cacheSize()).isZero();

        clock.addAndGet(TimeUnit.SECONDS.toNanos(61));
        currentScope.set(cred2);
        var afterFree = service.read("t", "actorA", negotiated("ws-target", ".", "tab-after", "prefer"), false);
        assertThat(afterFree).containsEntry("fromCache", false);
        @SuppressWarnings("unchecked")
        var rows = (List<Map<String, Object>>) afterFree.get("rows");
        assertThat(rows.getFirst().get("title")).isEqualTo("ReplacedAtCap");
    }

    @Test
    void repoReplacementWithEmptyCacheBumpsWorkspaceEpochAndDiscardsCrossCwdPending() throws Exception {
        // Legacy H1 (".", repo-1) with empty cache; slow R2 on "packages/sub" holding repo-1;
        // R3 on "." observes repo-2 (removing H1), then H3 is dropped by transient previewChecks -> R2 MUST fail 409.
        var scope = new PreviewScope("rev-1", GIT_A, "1:hash1");
        doAnswer(call -> summaryResult(scope, "repo-1", "owner/repo", "PUBLIC", "LegacyH1"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        service.read("t", "actorA", legacy("ws", ".", "tab-1"), false);
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isOne();

        var r2Entered = new CountDownLatch(1);
        var releaseR2 = new CountDownLatch(1);
        var releaseR2Ok = new AtomicBoolean();
        doAnswer(call -> {
            WorkspaceSelection sel = call.getArgument(2);
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                throw new ManagedAgentException(503, "workspace_files_busy", "Drop H3 transiently");
            }
            if ("packages/sub".equals(sel.cwdRelative())) {
                r2Entered.countDown();
                releaseR2Ok.set(releaseR2.await(5, TimeUnit.SECONDS));
                return summaryResult(scope, "repo-1", "owner/repo", "PUBLIC", "DeletedRepo1");
            }
            return summaryResult(scope, "repo-2", "owner/repo", "PUBLIC", "FreshRepo2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> slowR2 = pool.submit(
                    () -> service.read("t", "actorB", legacy("ws", "packages/sub", "tab-sub"), false));
            try {
                assertThat(r2Entered.await(5, TimeUnit.SECONDS)).isTrue();
                var h3 = service.read("t", "actorA", legacy("ws", ".", "tab-3"), false);
                assertThatThrownBy(() -> service.read("t", "actorA", detail("ws", ".", "tab-3", h3.get("previewId")), true))
                        .isInstanceOf(ManagedAgentException.class);
                assertThat(service.activeHandles()).isZero();
            } finally {
                releaseR2.countDown();
            }
            assertThatThrownBy(() -> slowR2.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseR2Ok.get()).isTrue();
        }
        assertThat(service.activeHandles()).isZero();
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void handlesOnlyCredRotationRefreshesPreferTicketAndFencesInFlightPreRotationChecks() throws Exception {
        var cred1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        var svc = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        svc.read("t", "actorA", negotiated("ws-rot", ".", "tab-1", "prefer"), false);
        var hA = svc.read("t", "actorA", negotiated("ws-rot", ".", "tab-2", "prefer"), false);

        var checksEntered = new CountDownLatch(1);
        var releaseChecks = new CountDownLatch(1);
        var releaseChecksOk = new AtomicBoolean();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                checksEntered.countDown();
                releaseChecksOk.set(releaseChecks.await(5, TimeUnit.SECONDS));
                return checksResult(cred1, "repo-1", "owner/repo", "PUBLIC");
            }
            return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "Cred2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());
        doAnswer(call -> cred2).when(executor).verifyPreviewScope(any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> preRotCheck = pool.submit(
                    () -> svc.read("t", "actorA", detail("ws-rot", ".", "tab-2", hA.get("previewId")), true));
            try {
                assertThat(checksEntered.await(5, TimeUnit.SECONDS)).isTrue();
                var rotated = svc.read("t", "actorA", negotiated("ws-rot", ".", "tab-3", "prefer"), false);
                assertThat(rotated).containsEntry("fromCache", false);
            } finally {
                releaseChecks.countDown();
            }
            assertThatThrownBy(() -> preRotCheck.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseChecksOk.get()).isTrue();
        }
        assertThat(svc.cacheSize()).isOne();
        assertThat(svc.epochBucketCount()).isZero();

        var rawCache = new ManagedGitHubPrPreviewCache();
        var tLate = rawCache.captureEpoch("t", "late", "ws");
        var t1 = rawCache.bindCredentialGeneration(rawCache.captureEpoch("t", "a", "ws"), "1:hash1", 10L);
        var t2 = rawCache.bindCredentialGeneration(rawCache.captureEpoch("t", "b", "ws"), "1:hash1", 11L);
        assertThat(rawCache.isEpochUnchanged(t1)).isTrue();
        assertThat(rawCache.isEpochUnchanged(t2)).isTrue();

        var tPost = rawCache.captureEpoch("t", "c", "ws");
        var refreshedPost = rawCache.bindCredentialGeneration(tPost, "2:hash2", 20L);
        assertThat(rawCache.isEpochUnchanged(refreshedPost)).isTrue();
        assertThat(rawCache.isRotationEpochUnchanged(refreshedPost)).isTrue();
        assertThat(rawCache.isEpochUnchanged(t1)).isFalse();
        assertThat(rawCache.isRotationEpochUnchanged(t1)).isFalse();
        assertThat(rawCache.isEpochUnchanged(t2)).isFalse();

        // Ticket whose credential was observed before the latest rotation cannot overwrite the newer stamp.
        var boundLate = rawCache.bindCredentialGeneration(tLate, "1:hash1", 25L);
        assertThat(rawCache.isEpochUnchanged(boundLate)).isFalse();
        assertThat(rawCache.isEpochUnchanged(refreshedPost)).isTrue();

        var otherPost = rawCache.bindCredentialGeneration(
                rawCache.captureEpoch("t", "d", "ws"), "2:hash2", 30L);
        assertThat(rawCache.isEpochUnchanged(otherPost)).isTrue();
        var localScope2 = ManagedGitHubPrPreviewCache.localScopeKey("t", "a", "ws", ".", cred2);
        var lookup = rawCache.lookupFresh(localScope2, 100L, refreshedPost, 0L);
        assertThat(lookup.entry()).isNull();
        assertThat(rawCache.isEpochUnchanged(lookup.ticket())).isTrue();
        assertThat(lookup.ticket()).isSameAs(refreshedPost);
        assertThat(lookup.ticket().credentialGeneration()).isEqualTo("2:hash2");

        var seeded = ManagedGitHubPrPreviewCache.createEntry(localScope2, cred2, "repo-1", "owner/repo",
                List.of(), Map.of(), false, 0L, TimeUnit.SECONDS.toNanos(60), 1L, 1L, 5L);
        assertThat(rawCache.put(seeded, refreshedPost, 0L)).isTrue();
        var lookupTicket = rawCache.bindCredentialGeneration(
                rawCache.captureEpoch("t", "reader", "ws"), "2:hash2", 40L);
        var hitLookup = rawCache.lookupFresh(localScope2, 100L, lookupTicket, 0L);
        assertThat(hitLookup.entry()).isSameAs(seeded);
        assertThat(hitLookup.entry().repositoryId()).isEqualTo("repo-1");
        assertThat(hitLookup.ticket()).isSameAs(lookupTicket);
        assertThat(rawCache.isEpochUnchanged(hitLookup.ticket())).isTrue();
        assertThat(rawCache.epochBucketCount()).isZero();

        for (var ticket : List.of(tLate, t1, t2, tPost, otherPost, lookupTicket)) {
            rawCache.releaseTicket(ticket);
        }
        assertThat(rawCache.epochBucketCount()).isZero();
    }

    @Test
    void findObservedRepoIsolatesGenerationScopeAndActorFallbackClauses() {
        var cache = new ManagedGitHubPrPreviewCache();
        var scopeB = new PreviewScope("rev-B1", GIT_A, "1:hash1");
        var localB = ManagedGitHubPrPreviewCache.localScopeKey("t", "actorB", "ws", ".", scopeB);
        var entryB = ManagedGitHubPrPreviewCache.createEntry(localB, scopeB, "repo-1", "owner/repo",
                List.of(), Map.of(), false, 0L, TimeUnit.SECONDS.toNanos(60), 1L, 1L, 1L);
        var tPutB = cache.captureEpoch("t", "actorB", "ws");
        assertThat(cache.put(entryB, tPutB, 0L)).isTrue();
        cache.releaseTicket(tPutB);

        // maxGenerationExclusive filter: entry at generation 1 is excluded when maxExclusive <= 1.
        assertThat(cache.findObservedRepo("t", "actorA", "ws", ".", 1L, null, 0L)).isNull();
        assertThat(cache.findObservedRepo("t", "actorA", "ws", ".", 2L, null, 0L)).isNotNull();

        // observedScope filter: credential mismatch and same-actor revision mismatch are excluded.
        var otherCred = new PreviewScope("rev-B1", GIT_A, "2:hash2");
        assertThat(cache.findObservedRepo("t", "actorB", "ws", ".", 10L, otherCred, 0L)).isNull();
        var otherRev = new PreviewScope("rev-B2", GIT_A, "1:hash1");
        assertThat(cache.findObservedRepo("t", "actorB", "ws", ".", 10L, otherRev, 0L)).isNull();
        assertThat(cache.findObservedRepo("t", "actorC", "ws", ".", 10L, otherRev, 0L)).isNotNull();

        // Preferred actor entry wins over cross-actor fallback (entryB inserted first).
        var scopeA = new PreviewScope("rev-A", GIT_A, "1:hash1");
        var localA = ManagedGitHubPrPreviewCache.localScopeKey("t", "actorA", "ws", ".", scopeA);
        var entryA = ManagedGitHubPrPreviewCache.createEntry(localA, scopeA, "repo-1", "owner/repo",
                List.of(), Map.of(), false, 0L, TimeUnit.SECONDS.toNanos(60), 1L, 1L, 2L);
        var tPutA = cache.captureEpoch("t", "actorA", "ws");
        assertThat(cache.put(entryA, tPutA, 0L)).isTrue();
        cache.releaseTicket(tPutA);

        var forA = cache.findObservedRepo("t", "actorA", "ws", ".", 10L, null, 0L);
        assertThat(forA).isNotNull();
        assertThat(forA.scopeActor()).isEqualTo("actorA");
        assertThat(forA.scope().revision()).isEqualTo("rev-A");
        var forC = cache.findObservedRepo("t", "actorC", "ws", ".", 10L, null, 0L);
        assertThat(forC).isNotNull();
        assertThat(forC.scopeActor()).isEqualTo("actorB");

        assertThat(cache.findObservedRepo("other-tenant", "actorB", "ws", ".", 10L, null, 0L)).isNull();
        assertThat(cache.findObservedRepo("t", "actorB", "other-ws", ".", 10L, null, 0L)).isNull();
        assertThat(cache.findObservedRepo("t", "actorB", "ws", "packages/other", 10L, null, 0L)).isNull();
        assertThat(cache.findObservedRepo("other-tenant", "actorA", "ws", ".", 10L, null, 0L)).isNull();
        assertThat(cache.findObservedRepo("t", "actorA", "other-ws", ".", 10L, null, 0L)).isNull();
        assertThat(cache.findObservedRepo("t", "actorA", "ws", "packages/other", 10L, null, 0L)).isNull();
    }

    @Test
    void findObservedRepoPrunesAndExcludesExpiredEntriesAtNowNanos() {
        var cache = new ManagedGitHubPrPreviewCache();
        var scopeB = new PreviewScope("rev-B1", GIT_A, "1:hash1");
        var localB = ManagedGitHubPrPreviewCache.localScopeKey("t", "actorB", "ws", ".", scopeB);
        var entryB = ManagedGitHubPrPreviewCache.createEntry(localB, scopeB, "repo-1", "owner/repo",
                List.of(), Map.of(), false, 0L, TimeUnit.SECONDS.toNanos(60), 1L, 1L, 1L);
        var tPutB = cache.captureEpoch("t", "actorB", "ws");
        assertThat(cache.put(entryB, tPutB, 0L)).isTrue();
        cache.releaseTicket(tPutB);

        assertThat(cache.findObservedRepo("t", "actorA", "ws", ".", 10L, null,
                TimeUnit.SECONDS.toNanos(59))).isNotNull();
        assertThat(cache.size()).isOne();

        assertThat(cache.findObservedRepo("t", "actorA", "ws", ".", 10L, null,
                TimeUnit.SECONDS.toNanos(60))).isNull();
        assertThat(cache.size()).isZero();
    }

    @Test
    void bindCredentialGenerationOrdersNonRevisionGenerationsByObservationSeqFallback() {
        var rawCache = new ManagedGitHubPrPreviewCache();
        var t1 = rawCache.captureEpoch("t", "a", "ws");
        var first = rawCache.bindCredentialGeneration(t1, "nonrev-a", 20L);
        assertThat(rawCache.isEpochUnchanged(first)).isTrue();

        var t2 = rawCache.captureEpoch("t", "b", "ws");
        var stale = rawCache.bindCredentialGeneration(t2, "nonrev-b", 15L);
        assertThat(rawCache.isEpochUnchanged(stale)).isFalse();
        assertThat(rawCache.isEpochUnchanged(first)).isTrue();
        assertThat(rawCache.epochBucketCount()).isZero();

        var fresh = rawCache.bindCredentialGeneration(t2, "nonrev-b", 25L);
        assertThat(rawCache.isEpochUnchanged(fresh)).isTrue();
        assertThat(rawCache.isEpochUnchanged(first)).isFalse();
        assertThat(rawCache.epochBucketCount()).isZero();

        rawCache.releaseTicket(t1);
        rawCache.releaseTicket(t2);
        assertThat(rawCache.epochBucketCount()).isZero();
    }
}
