package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.WorkspaceToken;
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
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedGitHubPrPreviewCacheRotationTest {
    private static final String SHA = "b".repeat(40);
    private static final String GIT_A = "1".repeat(64);

    private final WorkspaceGitHubExecutor executor = mock(WorkspaceGitHubExecutor.class);
    private final WorkspaceGitHubCredentialStore credentials = mock(WorkspaceGitHubCredentialStore.class);
    private final AtomicLong clock = new AtomicLong();
    private final AtomicReference<PreviewScope> currentScope = new AtomicReference<>(
            new PreviewScope("rev-1", GIT_A, "gen-1"));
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

    @Test
    void postRotationPreferCleanupDoesNotFenceConcurrentPostRotationRefresh() throws Exception {
        var cred1 = new PreviewScope("rev-1", GIT_A, "gen-1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "gen-2");
        currentScope.set(cred1);
        service.read("t", "actorA", negotiated("ws", ".", "tab-seed", "prefer"), false);
        assertThat(service.cacheSize()).isOne();

        currentScope.set(cred2);
        var preferProbeEntered = new CountDownLatch(1);
        var releasePreferProbe = new CountDownLatch(1);
        doAnswer(call -> {
            if ("actorA".equals(call.getArgument(1))) {
                preferProbeEntered.countDown();
                assertThat(releasePreferProbe.await(5, TimeUnit.SECONDS)).isTrue();
            }
            return cred2;
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        var refreshEntered = new CountDownLatch(1);
        var releaseRefresh = new CountDownLatch(1);
        doAnswer(call -> {
            if ("actorB".equals(call.getArgument(1))) {
                refreshEntered.countDown();
                assertThat(releaseRefresh.await(5, TimeUnit.SECONDS)).isTrue();
            }
            return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "Cred2-" + call.getArgument(1));
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> preferFuture = pool.submit(
                    () -> service.read("t", "actorA", negotiated("ws", ".", "tab-prefer", "prefer"), false));
            Future<Map<String, Object>> refreshFuture = null;
            try {
                assertThat(preferProbeEntered.await(5, TimeUnit.SECONDS)).isTrue();
                refreshFuture = pool.submit(
                        () -> service.read("t", "actorB", negotiated("ws", ".", "tab-refresh", "refresh"), false));
                assertThat(refreshEntered.await(5, TimeUnit.SECONDS)).isTrue();
                releasePreferProbe.countDown();
                assertThat(preferFuture.get(5, TimeUnit.SECONDS)).containsEntry("fromCache", false);
            } finally {
                releasePreferProbe.countDown();
                releaseRefresh.countDown();
            }
            var refreshed = refreshFuture.get(5, TimeUnit.SECONDS);
            assertThat(refreshed).containsEntry("fromCache", false);
            assertThat(service.cacheSize()).isEqualTo(2);
            assertThat(service.epochBucketCount()).isZero();
        }
    }

    @Test
    void postRotationHandleCleanupDoesNotFenceConcurrentPostRotationTicketViaRotationRefresh() throws Exception {
        var cred1 = new PreviewScope("rev-1", GIT_A, "gen-1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "gen-2");
        currentScope.set(cred1);
        service.read("t", "actorA", negotiated("ws", ".", "tab-seed", "prefer"), false);
        assertThat(service.cacheSize()).isOne();

        var r1ProbeEntered = new CountDownLatch(1);
        var releaseR1Probe = new CountDownLatch(1);
        doAnswer(call -> {
            if ("actorA".equals(call.getArgument(1))) {
                r1ProbeEntered.countDown();
                assertThat(releaseR1Probe.await(5, TimeUnit.SECONDS)).isTrue();
            }
            return cred2;
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        var r2PreviewEntered = new CountDownLatch(1);
        var releaseR2Preview = new CountDownLatch(1);
        doAnswer(call -> {
            String actor = call.getArgument(1);
            if ("actorB".equals(actor)) {
                r2PreviewEntered.countDown();
                assertThat(releaseR2Preview.await(5, TimeUnit.SECONDS)).isTrue();
            }
            return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "Cred2-" + actor);
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        currentScope.set(cred2);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> r1Future = pool.submit(
                    () -> service.read("t", "actorA", negotiated("ws", ".", "tab-r1", "prefer"), false));
            Future<Map<String, Object>> r2Future = null;
            try {
                assertThat(r1ProbeEntered.await(5, TimeUnit.SECONDS)).isTrue();
                r2Future = pool.submit(
                        () -> service.read("t", "actorB", negotiated("ws", ".", "tab-r2", "refresh"), false));
                assertThat(r2PreviewEntered.await(5, TimeUnit.SECONDS)).isTrue();
                releaseR1Probe.countDown();
                assertThat(r1Future.get(5, TimeUnit.SECONDS)).containsEntry("fromCache", false);
            } finally {
                releaseR1Probe.countDown();
                releaseR2Preview.countDown();
            }
            var r2 = r2Future.get(5, TimeUnit.SECONDS);
            assertThat(r2).containsEntry("fromCache", false);
            assertThat(service.cacheSize()).isEqualTo(2);
            assertThat(service.epochBucketCount()).isZero();
        }
    }

    @Test
    void preRotationTicketsRemainFencedOnCrossReplicaCredentialRotation() throws Exception {
        var cred1 = new PreviewScope("rev-1", GIT_A, "gen-1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "gen-2");
        currentScope.set(cred1);
        service.read("t", "a", negotiated("ws", ".", "tab-seed", "prefer"), false);

        var oldPreviewEntered = new CountDownLatch(1);
        var releaseOldPreview = new CountDownLatch(1);
        var liveCalls = new AtomicInteger();
        doAnswer(call -> {
            if (liveCalls.incrementAndGet() == 1) {
                oldPreviewEntered.countDown();
                assertThat(releaseOldPreview.await(5, TimeUnit.SECONDS)).isTrue();
                return summaryResult(cred1, "repo-1", "owner/repo", "PUBLIC", "StaleCred1");
            }
            return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "FreshCred2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> staleRefresh = pool.submit(
                    () -> service.read("t", "a", negotiated("ws", ".", "tab-old", "refresh"), false));
            try {
                assertThat(oldPreviewEntered.await(5, TimeUnit.SECONDS)).isTrue();
                currentScope.set(cred2);
                var fresh = service.read("t", "a", negotiated("ws", ".", "tab-new", "prefer"), false);
                assertThat(fresh).containsEntry("fromCache", false);
            } finally {
                releaseOldPreview.countDown();
            }
            assertThatThrownBy(() -> staleRefresh.get(5, TimeUnit.SECONDS))
                    .hasCauseInstanceOf(ManagedAgentException.class);
            assertThat(service.cacheSize()).isOne();
            assertThat(service.activeHandles()).isOne();
            assertThat(service.read("t", "a", negotiated("ws", ".", "tab-hit", "prefer"), false))
                    .containsEntry("fromCache", true);
        }
    }

    @Test
    void slowerCred1ObservationWithLargerCaptureSeqCannotRegressStampOrEvictCred2() throws Exception {
        var scope1 = new PreviewScope("rev-1", GIT_A, "gen-1");
        var scope2 = new PreviewScope("rev-1", GIT_A, "gen-2");
        var storeToken = new AtomicReference<>(new WorkspaceToken("tok-1", "gen-1"));
        when(credentials.workspaceToken(any(), any())).thenAnswer(inv -> storeToken.get());

        var aEnteredBeforeTokenRead = new CountDownLatch(1);
        var releaseATokenRead = new CountDownLatch(1);
        var bObservedCred1 = new CountDownLatch(1);
        var releaseBReturn = new CountDownLatch(1);
        doAnswer(call -> {
            String actor = call.getArgument(1);
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return checksResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC");
            }
            @SuppressWarnings("unchecked")
            Supplier<WorkspaceToken> source = call.getArgument(5);
            if ("late-obs-reader".equals(actor)) {
                WorkspaceToken observed = source.get();
                assertThat(observed.generation()).isEqualTo("gen-1");
                bObservedCred1.countDown();
                assertThat(releaseBReturn.await(5, TimeUnit.SECONDS)).isTrue();
                return summaryResult(scope1, "repo-1", "owner/repo", "PUBLIC", "Cred1-stale");
            }
            aEnteredBeforeTokenRead.countDown();
            assertThat(releaseATokenRead.await(5, TimeUnit.SECONDS)).isTrue();
            WorkspaceToken observed = source.get();
            assertThat(observed.generation()).isEqualTo("gen-2");
            return summaryResult(scope2, "repo-1", "owner/repo", "PUBLIC", "Cred2-fresh");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> aFuture = pool.submit(() -> service.read(
                    "t", "a-caller", negotiated("ws", ".", "client-a", "refresh"), false));
            Future<Map<String, Object>> bFuture;
            try {
                assertThat(aEnteredBeforeTokenRead.await(5, TimeUnit.SECONDS)).isTrue();
                bFuture = pool.submit(() -> service.read(
                        "t", "late-obs-reader", negotiated("ws", ".", "client-b", "refresh"), false));
                assertThat(bObservedCred1.await(5, TimeUnit.SECONDS)).isTrue();
                storeToken.set(new WorkspaceToken("tok-2", "gen-2"));
                currentScope.set(scope2);
                releaseATokenRead.countDown();
            } finally {
                releaseATokenRead.countDown();
            }
            Map<String, Object> aResult = aFuture.get(5, TimeUnit.SECONDS);
            assertThat(aResult).containsEntry("fromCache", false);
            Object aPreviewId = aResult.get("previewId");

            releaseBReturn.countDown();
            assertThatThrownBy(() -> bFuture.get(5, TimeUnit.SECONDS))
                    .hasCauseInstanceOf(ManagedAgentException.class);

            var hit = service.read("t", "a-caller",
                    negotiated("ws", ".", "client-c", "prefer"), false);
            assertThat(hit).containsEntry("fromCache", true);
            @SuppressWarnings("unchecked")
            List<Map<String, Object>> hitRows = (List<Map<String, Object>>) hit.get("rows");
            assertThat(hitRows.get(0)).containsEntry("title", "Cred2-fresh");

            var checks = service.read("t", "a-caller",
                    detail("ws", ".", "client-a", aPreviewId), true);
            assertThat(checks).containsEntry("kind", "previewChecks");
            assertThat(service.epochBucketCount()).isZero();
        } finally {
            releaseATokenRead.countDown();
            releaseBReturn.countDown();
        }
    }

    @Test
    void unboundColdScopeChangedFailureDoesNotRevokePostRotationCacheOrHandles() throws Exception {
        assertUnboundFailurePreservesPostRotation("workspace_file_scope_changed");
    }

    @Test
    void unboundColdWorkspaceDeniedFailureDoesNotRevokePostRotationCacheOrHandles() throws Exception {
        assertUnboundFailurePreservesPostRotation("workspace_forbidden");
    }

    private void assertUnboundFailurePreservesPostRotation(String failureCode) throws Exception {
        var scope1 = new PreviewScope("rev-1", GIT_A, "gen-1");
        var scope2 = new PreviewScope("rev-1", GIT_A, "gen-2");
        currentScope.set(scope1);
        var storeToken = new AtomicReference<>(new WorkspaceToken("tok-1", "gen-1"));
        when(credentials.workspaceToken(any(), any())).thenAnswer(inv -> storeToken.get());

        var bEnteredPreview = new CountDownLatch(1);
        var allowBFail = new CountDownLatch(1);
        var previewCalls = new AtomicInteger();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return checksResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC");
            }
            if (previewCalls.incrementAndGet() == 1) {
                bEnteredPreview.countDown();
                assertThat(allowBFail.await(5, TimeUnit.SECONDS)).isTrue();
                throw new ManagedAgentException(409, failureCode, "simulated late failure");
            }
            @SuppressWarnings("unchecked")
            Supplier<WorkspaceToken> source = call.getArgument(5);
            WorkspaceToken token = source.get();
            PreviewScope scope = "gen-2".equals(token.generation()) ? scope2 : scope1;
            return summaryResult(scope, "repo-1", "owner/repo", "PUBLIC", "Cred2-rows");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> bFuture = pool.submit(() -> service.read(
                    "t", "shared-actor", negotiated("ws", ".", "client-b", "refresh"), false));
            assertThat(bEnteredPreview.await(5, TimeUnit.SECONDS)).isTrue();

            storeToken.set(new WorkspaceToken("tok-2", "gen-2"));
            currentScope.set(scope2);
            Map<String, Object> aResult = service.read(
                    "t", "shared-actor", negotiated("ws", ".", "client-a", "refresh"), false);
            assertThat(aResult).containsEntry("fromCache", false);
            Object aPreviewId = aResult.get("previewId");
            assertThat(service.cacheSize()).isOne();

            allowBFail.countDown();
            assertThatThrownBy(() -> bFuture.get(5, TimeUnit.SECONDS))
                    .hasCauseInstanceOf(ManagedAgentException.class);

            var hit = service.read("t", "shared-actor",
                    negotiated("ws", ".", "client-c", "prefer"), false);
            assertThat(hit).containsEntry("fromCache", true);
            var checks = service.read("t", "shared-actor",
                    detail("ws", ".", "client-a", aPreviewId), true);
            assertThat(checks).containsEntry("kind", "previewChecks");
            assertThat(service.epochBucketCount()).isZero();
        } finally {
            allowBFail.countDown();
        }
    }

    @Test
    void staleSqlSnapshotWithSlowDecryptAndNewerObservationSeqCannotRegressRevisionStamp() throws Exception {
        var scope1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var scope2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        var storeToken = new AtomicReference<>(new WorkspaceToken("tok-1", "1:hash1"));
        var tokenCalls = new AtomicInteger();
        var bTokenReadStalled = new CountDownLatch(1);
        var releaseBTokenReturn = new CountDownLatch(1);
        var aEnteredPreview = new CountDownLatch(1);
        var releaseAPreview = new CountDownLatch(1);
        when(credentials.workspaceToken(any(), any())).thenAnswer(inv -> {
            // Token call order: A initialToken (1), B initialToken (2), B preview supplier (3), A preview supplier (4).
            int n = tokenCalls.incrementAndGet();
            if (n == 3) {
                bTokenReadStalled.countDown();
                assertThat(releaseBTokenReturn.await(5, TimeUnit.SECONDS)).isTrue();
                // SQL snapshot selected row rev 1 before blocking; post-SQL decrypt returns after rev 2 committed.
                return new WorkspaceToken("tok-1", "1:hash1");
            }
            return storeToken.get();
        });

        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return checksResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC");
            }
            String actor = call.getArgument(1);
            @SuppressWarnings("unchecked")
            Supplier<WorkspaceToken> source = call.getArgument(5);
            if ("early-gen2-capture".equals(actor)) {
                aEnteredPreview.countDown();
                assertThat(releaseAPreview.await(5, TimeUnit.SECONDS)).isTrue();
                WorkspaceToken token = source.get();
                assertThat(token.generation()).isEqualTo("2:hash2");
                return summaryResult(scope2, "repo-1", "owner/repo", "PUBLIC", "Cred2-fresh");
            }
            WorkspaceToken token = source.get();
            assertThat(token.generation()).isEqualTo("1:hash1");
            return summaryResult(scope1, "repo-1", "owner/repo", "PUBLIC", "Cred1-stale-snapshot");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            // A starts first and gets smaller sequence (generation=1), then pauses before token read.
            Future<Map<String, Object>> aFuture = pool.submit(() -> service.read(
                    "t", "early-gen2-capture", negotiated("ws", ".", "client-a", "refresh"), false));
            assertThat(aEnteredPreview.await(5, TimeUnit.SECONDS)).isTrue();
            // B starts second (larger generation=2) and stalls in its post-SQL credential read while snapshot was rev 1.
            Future<Map<String, Object>> bFuture = pool.submit(() -> service.read(
                    "t", "snapshot-staller", negotiated("ws", ".", "client-b", "refresh"), false));
            assertThat(bTokenReadStalled.await(5, TimeUnit.SECONDS)).isTrue();

            storeToken.set(new WorkspaceToken("tok-2", "2:hash2"));
            currentScope.set(scope2);
            releaseAPreview.countDown();
            Map<String, Object> aResult = aFuture.get(5, TimeUnit.SECONDS);
            assertThat(aResult).containsEntry("fromCache", false);
            Object aPreviewId = aResult.get("previewId");

            releaseBTokenReturn.countDown();
            assertThatThrownBy(() -> bFuture.get(5, TimeUnit.SECONDS))
                    .hasCauseInstanceOf(ManagedAgentException.class);

            var hit = service.read("t", "early-gen2-capture",
                    negotiated("ws", ".", "client-c", "prefer"), false);
            assertThat(hit).containsEntry("fromCache", true);
            @SuppressWarnings("unchecked")
            List<Map<String, Object>> hitRows = (List<Map<String, Object>>) hit.get("rows");
            assertThat(hitRows.get(0)).containsEntry("title", "Cred2-fresh");

            var checks = service.read("t", "early-gen2-capture",
                    detail("ws", ".", "client-a", aPreviewId), true);
            assertThat(checks).containsEntry("kind", "previewChecks");
            assertThat(service.epochBucketCount()).isZero();
        } finally {
            releaseAPreview.countDown();
            releaseBTokenReturn.countDown();
        }
    }

    @Test
    void bindCredentialGenerationOrdersRevisionPrefixBeforeObservationSeq() {
        var rawCache = new ManagedGitHubPrPreviewCache();
        var t1 = rawCache.captureEpoch("t", "a", "ws");
        var b10 = rawCache.bindCredentialGeneration(t1, "10:aaa", 500L);
        assertThat(rawCache.isEpochUnchanged(b10)).isTrue();

        var t2 = rawCache.captureEpoch("t", "b", "ws");
        var b9 = rawCache.bindCredentialGeneration(t2, "9:bbb", 999L);
        assertThat(rawCache.isEpochUnchanged(b9)).isFalse();
        assertThat(rawCache.isEpochUnchanged(b10)).isTrue();

        var t3 = rawCache.captureEpoch("t", "c", "ws");
        var b11 = rawCache.bindCredentialGeneration(t3, "11:ccc", 100L);
        assertThat(rawCache.isEpochUnchanged(b11)).isTrue();
        assertThat(rawCache.isEpochUnchanged(b10)).isFalse();

        for (var ticket : List.of(t1, t2, t3)) {
            rawCache.releaseTicket(ticket);
        }
        assertThat(rawCache.epochBucketCount()).isZero();
    }

    @Test
    void initialTokenStoreFailureMapsToContractErrorsAndReachesNeitherExecutorNorLeaksTickets() {
        doThrow(new IllegalStateException("db decrypt outage")).when(credentials).workspaceToken(any(), any());
        assertThatThrownBy(() -> service.read(
                "t", "actorA", negotiated("ws", ".", "tab", "prefer"), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(409);
                    assertThat(e.getCode()).isEqualTo("github_preview_unavailable");
                });

        doThrow(new ManagedAgentException(400, "invalid_request", "GitHub token is invalid."))
                .when(credentials).workspaceToken(any(), any());
        assertThatThrownBy(() -> service.read(
                "t", "actorA", negotiated("ws", ".", "tab", "prefer"), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(400);
                    assertThat(e.getCode()).isEqualTo("invalid_request");
                });
        assertThat(service.epochBucketCount()).isZero();
        verifyNoInteractions(executor);
    }
}
