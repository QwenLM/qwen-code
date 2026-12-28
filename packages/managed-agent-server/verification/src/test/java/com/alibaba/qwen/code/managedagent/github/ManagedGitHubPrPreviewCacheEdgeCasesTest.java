package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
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

    private final WorkspaceGitHubExecutor executor = mock(WorkspaceGitHubExecutor.class);
    private final WorkspaceGitHubCredentialStore credentials = mock(WorkspaceGitHubCredentialStore.class);
    private final AtomicLong clock = new AtomicLong();
    private final AtomicReference<PreviewScope> currentScope = new AtomicReference<>(
            new PreviewScope("rev-1", GIT_A, "cred-1"));
    private ManagedGitHubPrPreview service;

    @BeforeEach
    void setup() {
        when(executor.supportsPreview()).thenReturn(true);
        service = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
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
        var cred1 = new PreviewScope("rev-1", GIT_A, "cred-1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "cred-2");
        currentScope.set(cred1);

        var oldOpen = service.read("t", "actorA", negotiated("ws", ".", "tab-1", "prefer"), false);
        assertThat(oldOpen).containsEntry("fromCache", false);
        assertThat(service.cacheSize()).isOne();

        // 1a. Single-threaded cross-replica cred-1 -> cred-2 without calling preview.revoke()
        currentScope.set(cred2);
        var rotatedOpen = service.read("t", "actorA", negotiated("ws", ".", "tab-2", "prefer"), false);
        assertThat(rotatedOpen).containsEntry("fromCache", false);
        assertThat(service.cacheSize()).isOne();
        assertThat(service.activeHandles()).isOne();
        assertThat(service.epochBucketCount()).isZero();
        assertThatThrownBy(() -> service.read("t", "actorA", detail("ws", ".", "tab-1", oldOpen.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(service.read("t", "actorA", negotiated("ws", ".", "tab-3", "prefer"), false))
                .containsEntry("fromCache", true);

        // 1b. Concurrent pre-rotation cred-1 read is fenced while cred-2 prefer open succeeds
        var svcConcurrent = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        currentScope.set(cred1);
        svcConcurrent.read("t", "actorA", negotiated("ws", ".", "tab-init", "prefer"), false);

        var oldEntered = new CountDownLatch(1);
        var releaseOld = new CountDownLatch(1);
        doAnswer(call -> {
            if ("actorOld".equals(call.getArgument(1))) {
                oldEntered.countDown();
                assertThat(releaseOld.await(5, TimeUnit.SECONDS)).isTrue();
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
                    .hasCauseInstanceOf(ManagedAgentException.class);
            assertThat(svcConcurrent.cacheSize()).isOne();
            assertThat(svcConcurrent.read("t", "actorA", negotiated("ws", ".", "tab-hit", "prefer"), false))
                    .containsEntry("fromCache", true);
            assertThat(svcConcurrent.epochBucketCount()).isZero();
        }

        // 1c. Fall-through live call after self-triggered cred-1 -> cred-2 bump hits PRIVATE and still revokes sibling
        var svcPrivate = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        currentScope.set(cred1);
        doAnswer(call -> summaryResult(cred1, "repo-1", "owner/repo", "PUBLIC", "Cred1"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        svcPrivate.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);

        var fallthroughEntered = new CountDownLatch(1);
        var releaseFallthrough = new CountDownLatch(1);
        doAnswer(call -> {
            if ("actorA".equals(call.getArgument(1))) {
                fallthroughEntered.countDown();
                assertThat(releaseFallthrough.await(5, TimeUnit.SECONDS)).isTrue();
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
                    .hasCauseInstanceOf(ManagedAgentException.class);
            assertThat(svcPrivate.cacheSize()).isZero();
            assertThat(svcPrivate.activeHandles()).isZero();
            assertThat(svcPrivate.epochBucketCount()).isZero();
            assertThatThrownBy(() -> svcPrivate.read(
                    "t", "actorB", detail("ws", "packages/sub", "tab-b", siblingCred2.get("previewId")), true))
                    .isInstanceOf(ManagedAgentException.class);
        }
    }

    @Test
    void legacySummaryFencedByConcurrentPrivatePreviewChecksAndCredentialRotationAcrossCwds() throws Exception {
        // 2a. Concurrent previewChecks observing PRIVATE fences in-flight legacy 4-key summary on sibling cwd
        var openA = service.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);

        var legacyEntered = new CountDownLatch(1);
        var releaseLegacy = new CountDownLatch(1);
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return checksResult(currentScope.get(), "repo-1", "owner/repo", "PRIVATE");
            }
            legacyEntered.countDown();
            assertThat(releaseLegacy.await(5, TimeUnit.SECONDS)).isTrue();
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
                    .hasCauseInstanceOf(ManagedAgentException.class);
        }
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();
        assertThat(service.epochBucketCount()).isZero();

        // 2b. Credential rotation detected on "." discards earlier pending summary on sibling cwd
        var svcRot = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        var cred1 = new PreviewScope("rev-1", GIT_A, "cred-1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "cred-2");
        doAnswer(call -> summaryResult(cred1, "repo-1", "owner/repo", "PUBLIC", "Cred1"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        svcRot.read("t", "actorA", legacy("ws", ".", "tab-init"), false);

        var siblingPendingEntered = new CountDownLatch(1);
        var releaseSiblingPending = new CountDownLatch(1);
        doAnswer(call -> {
            WorkspaceSelection sel = call.getArgument(2);
            if ("packages/sub".equals(sel.cwdRelative())) {
                siblingPendingEntered.countDown();
                assertThat(releaseSiblingPending.await(5, TimeUnit.SECONDS)).isTrue();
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
                    .hasCauseInstanceOf(ManagedAgentException.class);
        }
        assertThat(svcRot.activeHandles()).isOne();
        assertThat(svcRot.epochBucketCount()).isZero();
    }

    @Test
    void applyFailurePreservesScopeActorForCrossActorFallbackAndPreservesActorBRevisionUpdate() throws Exception {
        // 3a. actorB caches repo-1 (rev-B, gen=1); actorA gen=2 (observedScope=null) races with actorA gen=3 (rev-A),
        // then gen=2 fails with SCOPE_CHANGED adopting actorB's scope -> actorA gen=3 MUST be evicted.
        var scopeA = new PreviewScope("rev-A", GIT_A, "cred-1");
        var scopeB1 = new PreviewScope("rev-B1", GIT_A, "cred-1");
        var scopeB2 = new PreviewScope("rev-B2", GIT_A, "cred-1");

        doAnswer(call -> summaryResult(scopeB1, "repo-1", "owner/repo", "PUBLIC", "ActorB"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        service.read("t", "actorB", negotiated("ws", ".", "tab-b", "prefer"), false);
        assertThat(service.cacheSize()).isOne();

        var actorA2Entered = new CountDownLatch(1);
        var releaseActorA2 = new CountDownLatch(1);
        var actorACalls = new AtomicInteger();
        doAnswer(call -> {
            if ("actorA".equals(call.getArgument(1)) && actorACalls.incrementAndGet() == 1) {
                actorA2Entered.countDown();
                assertThat(releaseActorA2.await(5, TimeUnit.SECONDS)).isTrue();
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
                    .hasCauseInstanceOf(ManagedAgentException.class);
        }
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();

        // 3b. Symmetric: actorB has E_B1 (".", rev-B1, gen=1) and E_B2 ("packages/sub", rev-B2, gen=3, same repo-1);
        // actorA gen=2 on "." fails SCOPE_CHANGED adopting E_B1 (scopeActor="actorB") -> E_B2 (rev-B2) MUST survive.
        var svcSym = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        doAnswer(call -> summaryResult(scopeB1, "repo-1", "owner/repo", "PUBLIC", "ActorB1"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        svcSym.read("t", "actorB", negotiated("ws", ".", "tab-b1", "prefer"), false);

        var symEntered = new CountDownLatch(1);
        var releaseSym = new CountDownLatch(1);
        doAnswer(call -> {
            if ("actorA".equals(call.getArgument(1))) {
                symEntered.countDown();
                assertThat(releaseSym.await(5, TimeUnit.SECONDS)).isTrue();
                throw new ManagedAgentException(409, "workspace_file_scope_changed", "Scope drift");
            }
            return summaryResult(scopeB2, "repo-1", "owner/repo", "PUBLIC", "ActorB2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());
        doAnswer(call -> scopeB2).when(executor).verifyPreviewScope(any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> actorAFail = pool.submit(
                    () -> svcSym.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false));
            try {
                assertThat(symEntered.await(5, TimeUnit.SECONDS)).isTrue();
                var actorB2 = svcSym.read(
                        "t", "actorB", negotiated("ws", "packages/sub", "tab-b2", "prefer"), false);
                assertThat(actorB2).containsEntry("fromCache", false);
                assertThat(svcSym.cacheSize()).isEqualTo(2);
            } finally {
                releaseSym.countDown();
            }
            assertThatThrownBy(() -> actorAFail.get(5, TimeUnit.SECONDS))
                    .hasCauseInstanceOf(ManagedAgentException.class);
            assertThat(svcSym.cacheSize()).isOne();
            assertThat(svcSym.activeHandles()).isOne();
            assertThat(svcSym.read("t", "actorB", negotiated("ws", "packages/sub", "tab-b3", "prefer"), false))
                    .containsEntry("fromCache", true);
            assertThat(svcSym.epochBucketCount()).isZero();
        }
    }
}
