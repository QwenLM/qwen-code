package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScopeChangedException;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.WorkspaceToken;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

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
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedGitHubPrPreviewCacheRotationTest {
    private static final String SHA = "b".repeat(40);
    private static final String GIT_A = "1".repeat(64);

    private final WorkspaceGitHubExecutor executor = mock(WorkspaceGitHubExecutor.class);
    private final WorkspaceGitHubCredentialStore credentials = mock(WorkspaceGitHubCredentialStore.class);
    private final AtomicLong clock = new AtomicLong();
    private final AtomicReference<PreviewScope> currentScope = new AtomicReference<>(
            new PreviewScope("rev-1", GIT_A, "1:hash1"));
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

    private static Map<String, Object> legacySummary(String ws, String cwd, String client) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("version", 1);
        body.put("workspaceId", ws);
        body.put("cwdRelative", cwd);
        body.put("clientId", client);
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

    @Test
    void postRotationPreferCleanupDoesNotFenceConcurrentPostRotationRefresh() throws Exception {
        var cred1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        currentScope.set(cred1);
        service.read("t", "actorA", negotiated("ws", ".", "tab-seed", "prefer"), false);
        assertThat(service.cacheSize()).isOne();

        currentScope.set(cred2);
        var preferProbeEntered = new CountDownLatch(1);
        var releasePreferProbe = new CountDownLatch(1);
        var preferProbeReleaseOk = new AtomicBoolean();
        doAnswer(call -> {
            if ("actorA".equals(call.getArgument(1))) {
                preferProbeEntered.countDown();
                preferProbeReleaseOk.set(releasePreferProbe.await(5, TimeUnit.SECONDS));
            }
            return cred2;
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        var refreshEntered = new CountDownLatch(1);
        var releaseRefresh = new CountDownLatch(1);
        var refreshReleaseOk = new AtomicBoolean();
        doAnswer(call -> {
            if ("actorB".equals(call.getArgument(1))) {
                refreshEntered.countDown();
                refreshReleaseOk.set(releaseRefresh.await(5, TimeUnit.SECONDS));
            }
            return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "Cred2-" + call.getArgument(1));
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        var observer = cache.captureEpoch("t", "observer", "ws");
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> preferFuture = pool.submit(
                    () -> service.read("t", "actorA", negotiated("ws", ".", "tab-prefer", "prefer"), false));
            Future<Map<String, Object>> refreshFuture = null;
            Throwable preferFailure;
            try {
                assertThat(preferProbeEntered.await(5, TimeUnit.SECONDS)).isTrue();
                refreshFuture = pool.submit(
                        () -> service.read("t", "actorB", negotiated("ws", ".", "tab-refresh", "refresh"), false));
                assertThat(refreshEntered.await(5, TimeUnit.SECONDS)).isTrue();
                releasePreferProbe.countDown();
                preferFailure = failureOf(preferFuture);
                assertThat(preferProbeReleaseOk).isTrue();
                assertThat(preferFailure).isNull();
            } finally {
                releasePreferProbe.countDown();
                releaseRefresh.countDown();
            }
            var refreshed = refreshFuture.get(5, TimeUnit.SECONDS);
            assertThat(preferFuture.get(5, TimeUnit.SECONDS)).containsEntry("fromCache", false);
            assertThat(refreshReleaseOk).isTrue();
            assertThat(refreshed).containsEntry("fromCache", false);
            assertThat(service.cacheSize()).isEqualTo(2);
            assertThat(service.epochBucketCount()).isZero();
        } finally {
            cache.releaseTicket(observer);
        }
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void postRotationHandleCleanupDoesNotFenceConcurrentPostRotationTicketViaRotationRefresh() throws Exception {
        var cred1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        currentScope.set(cred1);
        service.read("t", "actorA", negotiated("ws", ".", "tab-seed", "prefer"), false);
        assertThat(service.cacheSize()).isOne();

        var r1ProbeEntered = new CountDownLatch(1);
        var releaseR1Probe = new CountDownLatch(1);
        var r1ReleaseOk = new AtomicBoolean();
        doAnswer(call -> {
            if ("actorA".equals(call.getArgument(1))) {
                r1ProbeEntered.countDown();
                r1ReleaseOk.set(releaseR1Probe.await(5, TimeUnit.SECONDS));
            }
            return cred2;
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        var r2PreviewEntered = new CountDownLatch(1);
        var releaseR2Preview = new CountDownLatch(1);
        var r2ReleaseOk = new AtomicBoolean();
        doAnswer(call -> {
            String actor = call.getArgument(1);
            if ("actorB".equals(actor)) {
                r2PreviewEntered.countDown();
                r2ReleaseOk.set(releaseR2Preview.await(5, TimeUnit.SECONDS));
            }
            return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "Cred2-" + actor);
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        currentScope.set(cred2);
        var observer = cache.captureEpoch("t", "observer", "ws");
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> r1Future = pool.submit(
                    () -> service.read("t", "actorA", negotiated("ws", ".", "tab-r1", "prefer"), false));
            Future<Map<String, Object>> r2Future = null;
            Throwable r1Failure;
            try {
                assertThat(r1ProbeEntered.await(5, TimeUnit.SECONDS)).isTrue();
                r2Future = pool.submit(
                        () -> service.read("t", "actorB", negotiated("ws", ".", "tab-r2", "refresh"), false));
                assertThat(r2PreviewEntered.await(5, TimeUnit.SECONDS)).isTrue();
                releaseR1Probe.countDown();
                r1Failure = failureOf(r1Future);
                assertThat(r1ReleaseOk).isTrue();
                assertThat(r1Failure).isNull();
            } finally {
                releaseR1Probe.countDown();
                releaseR2Preview.countDown();
            }
            var r2 = r2Future.get(5, TimeUnit.SECONDS);
            assertThat(r2ReleaseOk).isTrue();
            assertThat(r2).containsEntry("fromCache", false);
            assertThat(service.cacheSize()).isEqualTo(2);
            assertThat(service.epochBucketCount()).isZero();
        } finally {
            cache.releaseTicket(observer);
        }
        assertThat(service.epochBucketCount()).isZero();
    }

    @ParameterizedTest
    @ValueSource(strings = {"prefer", "refresh"})
    void staleHandleCleanupKeepsEarlierSummaryBoundToCurrentCredential(String mode) throws Exception {
        var cred1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        when(credentials.workspaceToken(any(), any())).thenAnswer(
                call -> new WorkspaceToken("token", currentScope.get().credentialGeneration()));
        currentScope.set(cred1);
        service.read("t", "actorA", negotiated("ws", ".", "tab-seed", "prefer"), false);
        assertThat(service.activeHandles()).isOne();

        currentScope.set(cred2);
        var earlyEntered = new CountDownLatch(1);
        var releaseEarly = new CountDownLatch(1);
        var earlyReleaseOk = new AtomicBoolean();
        doAnswer(call -> {
            String actor = call.getArgument(1);
            if ("actorEarly".equals(actor)) {
                earlyEntered.countDown();
                earlyReleaseOk.set(releaseEarly.await(5, TimeUnit.SECONDS));
                return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "EarlyCred2");
            }
            return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "LaterCred2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> earlyFuture = pool.submit(
                    () -> service.read("t", "actorEarly", negotiated("ws", "sub", "tab-early", "refresh"), false));
            try {
                assertThat(earlyEntered.await(5, TimeUnit.SECONDS)).isTrue();
                var later = service.read("t", "actorA", negotiated("ws", ".", "tab-later", mode), false);
                assertThat(later).containsEntry("fromCache", false);
                assertThat(service.activeHandles()).isOne();
            } finally {
                releaseEarly.countDown();
            }
            assertThat(earlyFuture.get(5, TimeUnit.SECONDS)).containsEntry("fromCache", false);
            assertThat(earlyReleaseOk).isTrue();
            assertThat(service.activeHandles()).isEqualTo(2);
            assertThat(service.cacheSize()).isEqualTo(2);
        }
        assertThat(service.epochBucketCount()).isZero();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void rotationDoesNotHideAConcurrentRevisionChange(boolean revisionChanged) throws Exception {
        when(credentials.workspaceToken(any(), any())).thenAnswer(
                call -> new WorkspaceToken("token", currentScope.get().credentialGeneration()));
        service.read("t", "actorA", negotiated("ws", ".", "seed", "prefer"), false);
        var rotated = new PreviewScope("rev-1", GIT_A, "2:hash2");
        currentScope.set(rotated);
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var released = new AtomicBoolean();
        doAnswer(call -> {
            entered.countDown();
            released.set(release.await(5, TimeUnit.SECONDS));
            return summaryResult(rotated, "repo-1", "owner/repo", "PUBLIC", "Early");
        }).doAnswer(call -> summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC", "Later"))
                .doThrow(new ManagedAgentException(503, "workspace_files_busy", "Busy"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var early = pool.submit(() -> service.read("t", "actorA", negotiated("ws", ".", "early", "refresh"), false));
            try {
                assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                if (revisionChanged) {
                    currentScope.set(new PreviewScope("rev-2", GIT_A, "2:hash2"));
                }
                // A legacy read leaves no cached replacement, and a transient detail error removes its handle.
                var later = service.read("t", "actorA", legacySummary("ws", ".", "later"), false);
                var checks = detail("ws", ".", "later", later.get("previewId"));
                assertThatThrownBy(() -> service.read("t", "actorA", checks, true))
                        .satisfies(ManagedGitHubPrPreviewCacheRotationTest::assertUnavailable);
                assertThat(service.activeHandles()).isZero();
                assertThat(service.cacheSize()).isZero();
            } finally {
                release.countDown();
            }
            if (revisionChanged) {
                assertUnavailable(failureOf(early));
                assertThat(service.cacheSize()).isZero();
                assertThat(service.activeHandles()).isZero();
            } else {
                assertThat(early.get(5, TimeUnit.SECONDS)).containsEntry("fromCache", false);
            }
            assertThat(released).isTrue();
        }
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void preRotationTicketsRemainFencedOnCrossReplicaCredentialRotation() throws Exception {
        var cred1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var cred2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        var storeToken = new AtomicReference<>(new WorkspaceToken("tok-1", "1:hash1"));
        when(credentials.workspaceToken(any(), any())).thenAnswer(inv -> storeToken.get());
        currentScope.set(cred1);
        service.read("t", "a", negotiated("ws", ".", "tab-seed", "prefer"), false);

        var oldPreviewEntered = new CountDownLatch(1);
        var releaseOldPreview = new CountDownLatch(1);
        var oldReleaseOk = new AtomicBoolean();
        var staleObservedToken = new AtomicReference<String>();
        var previewCalls = new AtomicInteger();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Supplier<WorkspaceToken> source = call.getArgument(5);
            if (previewCalls.incrementAndGet() == 1) {
                staleObservedToken.set(source.get().generation());
                oldPreviewEntered.countDown();
                oldReleaseOk.set(releaseOldPreview.await(5, TimeUnit.SECONDS));
                return summaryResult(cred1, "repo-1", "owner/repo", "PRIVATE", "StaleCred1Private");
            }
            return summaryResult(cred2, "repo-1", "owner/repo", "PUBLIC", "FreshCred2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        var observer = cache.captureEpoch("t", "observer", "ws");
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> staleRefresh = pool.submit(
                    () -> service.read("t", "a", negotiated("ws", ".", "tab-old", "refresh"), false));
            Throwable staleFailure;
            try {
                assertThat(oldPreviewEntered.await(5, TimeUnit.SECONDS)).isTrue();
                storeToken.set(new WorkspaceToken("tok-2", "2:hash2"));
                currentScope.set(cred2);
                var fresh = service.read("t", "a", negotiated("ws", ".", "tab-new", "prefer"), false);
                assertThat(fresh).containsEntry("fromCache", false);
            } finally {
                releaseOldPreview.countDown();
            }
            staleFailure = failureOf(staleRefresh);
            assertThat(oldReleaseOk).isTrue();
            assertThat(staleObservedToken).hasValue("1:hash1");
            assertUnavailable(staleFailure);
            assertThat(service.epochBucketCount()).isZero();
            assertThat(service.cacheSize()).isOne();
            assertThat(service.activeHandles()).isOne();
            assertThat(service.read("t", "a", negotiated("ws", ".", "tab-hit", "prefer"), false))
                    .containsEntry("fromCache", true);
        } finally {
            cache.releaseTicket(observer);
        }
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void isRotationEpochUnchangedFencesStaleCredentialWhenEpochsMatch() {
        var rawCache = new ManagedGitHubPrPreviewCache();
        var staleHolder = rawCache.captureEpoch("t", "a", "ws");
        var stale = rawCache.bindCredentialGeneration(staleHolder, "1:hash1", 10L);
        var currentHolder = rawCache.captureEpoch("t", "b", "ws");
        var current = rawCache.bindCredentialGeneration(currentHolder, "2:hash2", 20L);
        try {
            assertThat(rawCache.isEpochUnchanged(stale)).isFalse();
            assertThat(rawCache.isRotationEpochUnchanged(stale)).isFalse();
            assertThat(rawCache.isRotationEpochUnchanged(current)).isTrue();
        } finally {
            rawCache.releaseTicket(staleHolder);
            rawCache.releaseTicket(currentHolder);
        }
        assertThat(rawCache.epochBucketCount()).isZero();
    }

    @Test
    void slowerCred1ObservationWithLargerCaptureSeqCannotRegressStampOrEvictCred2() throws Exception {
        var scope1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var scope2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        var storeToken = new AtomicReference<>(new WorkspaceToken("tok-1", "1:hash1"));
        when(credentials.workspaceToken(any(), any())).thenAnswer(inv -> storeToken.get());

        var aEnteredBeforeTokenRead = new CountDownLatch(1);
        var releaseATokenRead = new CountDownLatch(1);
        var aReleaseOk = new AtomicBoolean();
        var bObservedCred1 = new CountDownLatch(1);
        var releaseBReturn = new CountDownLatch(1);
        var bReleaseOk = new AtomicBoolean();
        var aObservedGen = new AtomicReference<String>();
        var bObservedGen = new AtomicReference<String>();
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
                // First read consumes B's seeded pre-rotation token, as in verifyLocal.
                WorkspaceToken observed = source.get();
                bObservedGen.set(observed.generation());
                bObservedCred1.countDown();
                bReleaseOk.set(releaseBReturn.await(5, TimeUnit.SECONDS));
                return summaryResult(scope1, "repo-1", "owner/repo", "PUBLIC", "Cred1-stale");
            }
            source.get();
            aEnteredBeforeTokenRead.countDown();
            aReleaseOk.set(releaseATokenRead.await(5, TimeUnit.SECONDS));
            // Second read matches preview's post-fetch credential re-check on the store.
            WorkspaceToken observed = source.get();
            aObservedGen.set(observed.generation());
            return summaryResult(scope2, "repo-1", "owner/repo", "PUBLIC", "Cred2-fresh");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        var observer = cache.captureEpoch("t", "observer", "ws");
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> aFuture = pool.submit(() -> service.read(
                    "t", "a-caller", negotiated("ws", ".", "client-a", "refresh"), false));
            Future<Map<String, Object>> bFuture = null;
            Throwable bFailure;
            Map<String, Object> aResult;
            try {
                assertThat(aEnteredBeforeTokenRead.await(5, TimeUnit.SECONDS)).isTrue();
                bFuture = pool.submit(() -> service.read(
                        "t", "late-obs-reader", negotiated("ws", ".", "client-b", "refresh"), false));
                assertThat(bObservedCred1.await(5, TimeUnit.SECONDS)).isTrue();
                storeToken.set(new WorkspaceToken("tok-2", "2:hash2"));
                currentScope.set(scope2);
                releaseATokenRead.countDown();
                aResult = aFuture.get(5, TimeUnit.SECONDS);
                assertThat(bObservedGen).hasValue("1:hash1");
                assertThat(aObservedGen).hasValue("2:hash2");
            } finally {
                releaseATokenRead.countDown();
            }
            assertThat(aReleaseOk).isTrue();
            assertThat(aResult).containsEntry("fromCache", false);
            Object aPreviewId = aResult.get("previewId");

            releaseBReturn.countDown();
            bFailure = failureOf(bFuture);
            assertThat(bReleaseOk).isTrue();
            assertThat(bObservedGen).hasValue("1:hash1");
            assertUnavailable(bFailure);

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
            cache.releaseTicket(observer);
        }
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void preRotationScopeChangedWhilePostRotationRequestInFlightDoesNotFenceIt() throws Exception {
        var scope1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var scope2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        var storeToken = new AtomicReference<>(new WorkspaceToken("tok-1", "1:hash1"));
        when(credentials.workspaceToken(any(), any())).thenAnswer(inv -> storeToken.get());
        currentScope.set(scope1);

        var r1Entered = new CountDownLatch(1);
        var releaseR1 = new CountDownLatch(1);
        var r1ReleaseOk = new AtomicBoolean();
        var r1PostFetchToken = new AtomicReference<String>();
        var r2Entered = new CountDownLatch(1);
        var releaseR2 = new CountDownLatch(1);
        var r2ReleaseOk = new AtomicBoolean();
        doAnswer(call -> {
            String actor = call.getArgument(1);
            @SuppressWarnings("unchecked")
            Supplier<WorkspaceToken> source = call.getArgument(5);
            if ("actorR1".equals(actor)) {
                // Like verifyLocal, capture the credential before the remote fetch and re-read after.
                WorkspaceToken before = source.get();
                r1Entered.countDown();
                r1ReleaseOk.set(releaseR1.await(5, TimeUnit.SECONDS));
                WorkspaceToken after = source.get();
                r1PostFetchToken.set(after.generation());
                if (!before.equals(after)) {
                    throw new PreviewScopeChangedException(scope1, false);
                }
                return summaryResult(scope1, "repo-1", "owner/repo", "PUBLIC", "R1");
            }
            source.get();
            r2Entered.countDown();
            r2ReleaseOk.set(releaseR2.await(5, TimeUnit.SECONDS));
            return summaryResult(scope2, "repo-1", "owner/repo", "PUBLIC", "R2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        var observer = cache.captureEpoch("t", "observer", "ws");
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> r1Future = pool.submit(
                    () -> service.read("t", "actorR1", negotiated("ws", ".", "tab-r1", "refresh"), false));
            Future<Map<String, Object>> r2Future = null;
            Throwable r1Failure;
            try {
                assertThat(r1Entered.await(5, TimeUnit.SECONDS)).isTrue();
                storeToken.set(new WorkspaceToken("tok-2", "2:hash2"));
                currentScope.set(scope2);
                r2Future = pool.submit(
                        () -> service.read("t", "actorR2", negotiated("ws", ".", "tab-r2", "refresh"), false));
                assertThat(r2Entered.await(5, TimeUnit.SECONDS)).isTrue();
                // R2 has registered its newer credential but has not published a summary yet.
                releaseR1.countDown();
                r1Failure = failureOf(r1Future);
                assertThat(r1ReleaseOk).isTrue();
                assertThat(r1PostFetchToken).hasValue("2:hash2");
                assertUnavailable(r1Failure);
                // R2's ticket is still live here: any cross-request workspaceEpoch bump would be visible.
                assertThat(service.epochBucketCount()).isZero();
            } finally {
                releaseR1.countDown();
            }
            releaseR2.countDown();
            var r2 = r2Future.get(5, TimeUnit.SECONDS);
            assertThat(r2ReleaseOk).isTrue();
            assertThat(r2).containsEntry("fromCache", false);
            assertThat(service.cacheSize()).isOne();
            assertThat(service.epochBucketCount()).isZero();
        } finally {
            releaseR2.countDown();
            cache.releaseTicket(observer);
        }
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void expiredCleanupAfterSlowInitialReadPreservesNewerCredentialPending() throws Exception {
        var old = new WorkspaceToken("tok-1", "1:hash1");
        var fresh = new WorkspaceToken("tok-2", "2:hash2");
        var snapshotTaken = new CountDownLatch(1);
        var freshPending = new CountDownLatch(1);
        var publish = new CountDownLatch(1);
        var reads = new AtomicInteger();
        var registeredFirst = new AtomicBoolean();
        var released = new AtomicBoolean();
        var observed = new AtomicReference<WorkspaceToken>();
        when(credentials.workspaceToken(any(), any())).thenAnswer(call -> {
            if (reads.incrementAndGet() == 1) {
                snapshotTaken.countDown();
                registeredFirst.set(freshPending.await(5, TimeUnit.SECONDS));
                return old;
            }
            return fresh;
        });
        doAnswer(call -> {
            Supplier<WorkspaceToken> source = call.getArgument(5);
            var seed = source.get();
            var scope = new PreviewScope("rev-1", GIT_A, seed.generation());
            if (seed.equals(old)) {
                observed.set(source.get());
                clock.set(TimeUnit.SECONDS.toNanos(30));
                throw new PreviewScopeChangedException(scope, false);
            }
            freshPending.countDown();
            released.set(publish.await(5, TimeUnit.SECONDS));
            return summaryResult(scope, "repo-1", "owner/repo", "PUBLIC", "Fresh");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var stale = pool.submit(() -> service.read("t", "a", negotiated("ws", ".", "old", "refresh"), false));
            assertThat(snapshotTaken.await(5, TimeUnit.SECONDS)).isTrue();
            clock.set(TimeUnit.SECONDS.toNanos(1));
            var current = pool.submit(() -> service.read("t", "a", negotiated("ws", ".", "new", "refresh"), false));
            try {
                assertUnavailable(failureOf(stale));
                assertThat(registeredFirst).isTrue();
                assertThat(observed).hasValue(fresh);
                assertThat(reads).hasValue(3);
            } finally {
                publish.countDown();
            }
            assertThat(current.get(5, TimeUnit.SECONDS)).containsEntry("fromCache", false).containsKey("previewId");
            assertThat(released).isTrue();
            assertThat(service.cacheSize()).isOne();
            assertThat(service.activeHandles()).isOne();
            assertThat(service.epochBucketCount()).isZero();
        }
    }

    @Test
    void lateRegisteredStaleCleanupReReadPreservesPublishedPostRotationPreview() throws Exception {
        var scope1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var scope2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        var old = new WorkspaceToken("tok-1", "1:hash1");
        var fresh = new WorkspaceToken("tok-2", "2:hash2");
        currentScope.set(scope2);
        var storeToken = new AtomicReference<>(old);
        var snapshotTaken = new CountDownLatch(1);
        var seedPublished = new CountDownLatch(1);
        var released = new AtomicBoolean();
        var postFetchToken = new AtomicReference<WorkspaceToken>();
        var reads = new AtomicInteger();
        when(credentials.workspaceToken(any(), any())).thenAnswer(call -> {
            if (reads.incrementAndGet() == 1) {
                snapshotTaken.countDown();
                released.set(seedPublished.await(5, TimeUnit.SECONDS));
                return old;
            }
            return storeToken.get();
        });
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return checksResult(scope2, "repo-1", "owner/repo", "PUBLIC");
            }
            if ("stale".equals(call.getArgument(1))) {
                Supplier<WorkspaceToken> source = call.getArgument(5);
                source.get();
                postFetchToken.set(source.get());
                throw new PreviewScopeChangedException(scope1, false);
            }
            return summaryResult(scope2, "repo-1", "owner/repo", "PUBLIC", "PostRotation");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> stale = pool.submit(() -> service.read(
                    "t", "stale", negotiated("ws", ".", "tab-stale", "refresh"), false));
            assertThat(snapshotTaken.await(5, TimeUnit.SECONDS)).isTrue();
            storeToken.set(fresh);
            Map<String, Object> seeded = service.read(
                    "t", "seed", negotiated("ws", ".", "tab-seed", "refresh"), false);
            assertThat(seeded).containsEntry("fromCache", false);
            // Seeding request released its ticket, clearing currentCredentials while its handle and entry survive.
            assertThat(service.epochBucketCount()).isZero();
            seedPublished.countDown();
            assertUnavailable(failureOf(stale));
            assertThat(released).isTrue();
            assertThat(postFetchToken).hasValue(fresh);

            assertThat(service.cacheSize()).isOne();
            assertThat(service.activeHandles()).isOne();
            Map<String, Object> checks = service.read("t", "seed",
                    detail("ws", ".", "tab-seed", seeded.get("previewId")), true);
            assertThat(checks).containsEntry("kind", "previewChecks");
            assertThat(service.epochBucketCount()).isZero();
        }
    }

    @Test
    void lateScopeChangeRevokesTheOriginalSummaryBehindASharedCacheHit() throws Exception {
        when(credentials.workspaceToken(any(), any())).thenReturn(new WorkspaceToken("tok-1", "1:hash1"));
        service.read("t", "actorA", negotiated("ws", ".", "seed", "prefer"), false);
        var hit = service.read("t", "actorA", negotiated("ws", ".", "hit", "prefer"), false);
        assertThat(hit).containsEntry("fromCache", true);
        var checks = detail("ws", ".", "hit", hit.get("previewId"));
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var released = new AtomicBoolean();
        doAnswer(call -> {
            entered.countDown();
            released.set(release.await(5, TimeUnit.SECONDS));
            throw new PreviewScopeChangedException(currentScope.get(), false);
        }).doThrow(new ManagedAgentException(503, "workspace_files_busy", "Busy"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var delayed = pool.submit(() -> service.read("t", "actorA", checks, true));
            try {
                assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThatThrownBy(() -> service.read("t", "actorA", checks, true)).satisfies(
                        ManagedGitHubPrPreviewCacheRotationTest::assertUnavailable);
                assertThat(service.activeHandles()).isOne();
                assertThat(service.cacheSize()).isOne();
            } finally {
                release.countDown();
            }
            assertUnavailable(failureOf(delayed));
            assertThat(released).isTrue();
        }
        assertThat(service.activeHandles()).isZero();
        assertThat(service.cacheSize()).isZero();
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void sameCredentialLocalScopeChangedStillRevokesSiblingCacheAndHandles() throws Exception {
        var scopeRev1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var scopeRev2 = new PreviewScope("rev-2", GIT_A, "1:hash1");
        var storeToken = new AtomicReference<>(new WorkspaceToken("tok-1", "1:hash1"));
        when(credentials.workspaceToken(any(), any())).thenAnswer(inv -> storeToken.get());
        currentScope.set(scopeRev1);
        var sibling = service.read("t", "actorB", negotiated("ws", ".", "tab-b", "prefer"), false);
        assertThat(service.cacheSize()).isOne();
        assertThat(service.activeHandles()).isOne();

        doAnswer(call -> {
            throw new PreviewScopeChangedException(scopeRev2, false);
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        assertThatThrownBy(() -> service.read("t", "actorA", negotiated("ws", ".", "tab-a", "refresh"), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                });
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();
        assertThatThrownBy(() -> service.read(
                "t", "actorB", detail("ws", ".", "tab-b", sibling.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void proofInvalidatedWithNewerCredentialGenerationStillRevokesOlderCacheAndHandles() throws Exception {
        var scope1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var scope2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        var storeToken = new AtomicReference<>(new WorkspaceToken("tok-1", "1:hash1"));
        when(credentials.workspaceToken(any(), any())).thenAnswer(inv -> storeToken.get());
        currentScope.set(scope1);
        // Keep a workspace ticket active so currentCredentials retains A's bound stamp after A returns.
        var activeHolder = cache.captureEpoch("t", "actorA", "ws");
        try {
            service.read("t", "actorA", negotiated("ws", ".", "tab-a", "refresh"), false);
            assertThat(service.cacheSize()).isOne();
            assertThat(service.activeHandles()).isOne();

            storeToken.set(new WorkspaceToken("tok-2", "2:hash2"));
            currentScope.set(scope2);
            var bObservedToken = new AtomicReference<String>();
            doAnswer(call -> {
                @SuppressWarnings("unchecked")
                Supplier<WorkspaceToken> source = call.getArgument(5);
                bObservedToken.set(source.get().generation());
                return summaryResult(scope2, "repo-1", "owner/repo", "PRIVATE", "PrivateCred2");
            }).when(executor).preview(any(), any(), any(), any(), any(), any());

            assertThatThrownBy(() -> service.read("t", "actorB", negotiated("ws", ".", "tab-b", "refresh"), false))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                    });
            assertThat(bObservedToken).hasValue("2:hash2");
            assertThat(service.cacheSize()).isZero();
            assertThat(service.activeHandles()).isZero();
        } finally {
            cache.releaseTicket(activeHolder);
        }
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void seededInitialTokenServesFirstProbeWithoutDuplicateStoreRead() throws Exception {
        var scope1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        currentScope.set(scope1);
        var token = new WorkspaceToken("tok-1", "1:hash1");
        when(credentials.workspaceToken("t", "ws")).thenReturn(token);
        var firstProbeGen = new AtomicReference<String>();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Supplier<WorkspaceToken> source = call.getArgument(5);
            firstProbeGen.set(source.get().generation());
            return summaryResult(scope1, "repo-1", "owner/repo", "PUBLIC", "Cold");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        // Cold legacy summary: preview's single supplier probe consumes the seeded initialToken.
        var cold = service.read("t", "actorA", legacySummary("ws", ".", "tab-leg"), false);
        assertThat(cold).isNotEmpty();
        assertThat(firstProbeGen).hasValue("1:hash1");
        verify(credentials, times(1)).workspaceToken("t", "ws");

        // Seed a negotiated cache entry, then measure the prefer hit separately.
        doAnswer(call -> summaryResult(scope1, "repo-1", "owner/repo", "PUBLIC", "Seed"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        service.read("t", "actorA", negotiated("ws", ".", "tab-seed", "refresh"), false);

        // Prefer hit runs verifyPreviewScope twice (beforeScope and afterScope); the mock probes the
        // supplier once per verify, so the first verify consumes the seed and only afterScope hits the store.
        clearInvocations(credentials);
        var verifyProbeCount = new AtomicInteger();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Supplier<WorkspaceToken> source = call.getArgument(3);
            source.get();
            verifyProbeCount.incrementAndGet();
            return scope1;
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());
        var hit = service.read("t", "actorA", negotiated("ws", ".", "tab-prefer", "prefer"), false);
        assertThat(hit).containsEntry("fromCache", true);
        assertThat(verifyProbeCount).hasValue(2);
        verify(credentials, times(2)).workspaceToken("t", "ws");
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
        var scope1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var scope2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        currentScope.set(scope1);
        var storeToken = new AtomicReference<>(new WorkspaceToken("tok-1", "1:hash1"));
        when(credentials.workspaceToken(any(), any())).thenAnswer(inv -> storeToken.get());

        var bEnteredPreview = new CountDownLatch(1);
        var allowBFail = new CountDownLatch(1);
        var bReleaseOk = new AtomicBoolean();
        var previewCalls = new AtomicInteger();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return checksResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC");
            }
            if (previewCalls.incrementAndGet() == 1) {
                bEnteredPreview.countDown();
                bReleaseOk.set(allowBFail.await(5, TimeUnit.SECONDS));
                throw new ManagedAgentException(409, failureCode, "simulated late failure");
            }
            @SuppressWarnings("unchecked")
            Supplier<WorkspaceToken> source = call.getArgument(5);
            WorkspaceToken token = source.get();
            PreviewScope scope = "2:hash2".equals(token.generation()) ? scope2 : scope1;
            return summaryResult(scope, "repo-1", "owner/repo", "PUBLIC", "Cred2-rows");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        var cProbeEntered = new CountDownLatch(1);
        var releaseCProbe = new CountDownLatch(1);
        var cProbeReleaseOk = new AtomicBoolean();
        var verifyStallArmed = new AtomicBoolean();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Supplier<WorkspaceToken> source = call.getArgument(3);
            source.get();
            if (verifyStallArmed.compareAndSet(true, false)) {
                cProbeEntered.countDown();
                cProbeReleaseOk.set(releaseCProbe.await(5, TimeUnit.SECONDS));
            }
            return currentScope.get();
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        var observer = cache.captureEpoch("t", "observer", "ws");
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> bFuture = pool.submit(() -> service.read(
                    "t", "shared-actor", negotiated("ws", ".", "client-b", "refresh"), false));
            assertThat(bEnteredPreview.await(5, TimeUnit.SECONDS)).isTrue();

            storeToken.set(new WorkspaceToken("tok-2", "2:hash2"));
            currentScope.set(scope2);
            Map<String, Object> aResult = service.read(
                    "t", "shared-actor", negotiated("ws", ".", "client-a", "refresh"), false);
            assertThat(aResult).containsEntry("fromCache", false);
            Object aPreviewId = aResult.get("previewId");
            assertThat(service.cacheSize()).isOne();

            // Hold a post-rotation prefer ticket in flight across B's failure so any epoch bump or
            // cross-request eviction during B's applyFailure breaks this live ticket.
            verifyStallArmed.set(true);
            Future<Map<String, Object>> cFuture = pool.submit(() -> service.read(
                    "t", "shared-actor", negotiated("ws", ".", "client-c", "prefer"), false));
            Throwable bFailure;
            try {
                assertThat(cProbeEntered.await(5, TimeUnit.SECONDS)).isTrue();
                allowBFail.countDown();
                bFailure = failureOf(bFuture);
                assertThat(bReleaseOk).isTrue();
                assertUnavailable(bFailure);
                assertThat(service.epochBucketCount()).isZero();
            } finally {
                allowBFail.countDown();
                releaseCProbe.countDown();
            }
            var cResult = cFuture.get(5, TimeUnit.SECONDS);
            assertThat(cProbeReleaseOk).isTrue();
            assertThat(cResult).containsEntry("fromCache", true);

            var hit = service.read("t", "shared-actor",
                    negotiated("ws", ".", "client-d", "prefer"), false);
            assertThat(hit).containsEntry("fromCache", true);
            var checks = service.read("t", "shared-actor",
                    detail("ws", ".", "client-a", aPreviewId), true);
            assertThat(checks).containsEntry("kind", "previewChecks");
            assertThat(service.epochBucketCount()).isZero();
        } finally {
            allowBFail.countDown();
            releaseCProbe.countDown();
            cache.releaseTicket(observer);
        }
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void staleSqlSnapshotWithSlowDecryptAndNewerObservationSeqCannotRegressRevisionStamp() throws Exception {
        var scope1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var scope2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        var storeToken = new AtomicReference<>(new WorkspaceToken("tok-1", "1:hash1"));
        var tokenCalls = new AtomicInteger();
        var bTokenReadStalled = new CountDownLatch(1);
        var releaseBTokenReturn = new CountDownLatch(1);
        var bTokenReadReleaseOk = new AtomicBoolean();
        var aEnteredPreview = new CountDownLatch(1);
        var releaseAPreview = new CountDownLatch(1);
        var aReleaseOk = new AtomicBoolean();
        var aTokenGen = new AtomicReference<String>();
        var bTokenGen = new AtomicReference<String>();
        when(credentials.workspaceToken(any(), any())).thenAnswer(inv -> {
            // Store token call order: A initial (1), B initial (2), B post-seed supplier read (3), A post-seed read (4).
            int n = tokenCalls.incrementAndGet();
            if (n == 3) {
                bTokenReadStalled.countDown();
                bTokenReadReleaseOk.set(releaseBTokenReturn.await(5, TimeUnit.SECONDS));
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
                source.get();
                aEnteredPreview.countDown();
                aReleaseOk.set(releaseAPreview.await(5, TimeUnit.SECONDS));
                WorkspaceToken token = source.get();
                aTokenGen.set(token.generation());
                return summaryResult(scope2, "repo-1", "owner/repo", "PUBLIC", "Cred2-fresh");
            }
            source.get();
            WorkspaceToken token = source.get();
            bTokenGen.set(token.generation());
            return summaryResult(scope1, "repo-1", "owner/repo", "PUBLIC", "Cred1-stale-snapshot");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        var observer = cache.captureEpoch("t", "observer", "ws");
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            // A starts first and gets smaller sequence (generation=1), then pauses before its second token read.
            Future<Map<String, Object>> aFuture = pool.submit(() -> service.read(
                    "t", "early-gen2-capture", negotiated("ws", ".", "client-a", "refresh"), false));
            assertThat(aEnteredPreview.await(5, TimeUnit.SECONDS)).isTrue();
            // B starts second (larger generation=2) and stalls in its SQL token read while snapshot was rev 1.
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
            Throwable bFailure = failureOf(bFuture);
            assertThat(aReleaseOk).isTrue();
            assertThat(bTokenReadReleaseOk).isTrue();
            assertThat(aTokenGen).hasValue("2:hash2");
            assertThat(bTokenGen).hasValue("1:hash1");
            assertUnavailable(bFailure);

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
            cache.releaseTicket(observer);
        }
        assertThat(service.epochBucketCount()).isZero();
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

        rawCache.releaseTicket(t2);
        rawCache.releaseTicket(t3);
        try {
            assertThat(rawCache.epochBucketCount()).isZero();
        } finally {
            rawCache.releaseTicket(t1);
        }
        assertThat(rawCache.epochBucketCount()).isZero();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void tokenStoreReadsShareTheRequestDeadline(boolean duringCleanup) throws Exception {
        long nearDeadline = TimeUnit.MILLISECONDS.toNanos(29_750);
        var interrupted = new CountDownLatch(1);
        if (duringCleanup) {
            service.read("t", "actorA", negotiated("ws", ".", "seed", "prefer"), false);
            doAnswer(call -> {
                clock.set(nearDeadline);
                throw new PreviewScopeChangedException(currentScope.get(), false);
            }).when(executor).preview(any(), any(), any(), any(), any(), any());
        } else {
            service = new ManagedGitHubPrPreview(true, true, executor, credentials,
                    () -> clock.getAndSet(nearDeadline), cache);
        }
        var initial = new AtomicBoolean(duringCleanup);
        when(credentials.workspaceToken(any(), any())).thenAnswer(call -> {
            if (initial.getAndSet(false)) {
                return new WorkspaceToken("tok-1", "1:hash1");
            }
            try {
                new CountDownLatch(1).await(3, TimeUnit.SECONDS);
            } catch (InterruptedException cancelled) {
                interrupted.countDown();
                throw cancelled;
            }
            return null;
        });
        assertThatThrownBy(() -> service.read("t", "actorA", negotiated("ws", ".", "tab", "refresh"), false))
                .satisfies(ManagedGitHubPrPreviewCacheRotationTest::assertUnavailable);
        assertThat(interrupted.await(2, TimeUnit.SECONDS)).isTrue();
        assertThat(service.activeHandles()).isZero();
        assertThat(service.cacheSize()).isZero();
        assertThat(service.epochBucketCount()).isZero();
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
