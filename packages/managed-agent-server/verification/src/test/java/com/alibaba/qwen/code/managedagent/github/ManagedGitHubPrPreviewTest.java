package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.HashMap;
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

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedGitHubPrPreviewTest {
    private static final String SHA = "a".repeat(40);
    private final WorkspaceGitHubExecutor executor = mock(WorkspaceGitHubExecutor.class);
    private final AtomicLong clock = new AtomicLong();
    private final ManagedGitHubPrPreview service = new ManagedGitHubPrPreview(true, executor,
            mock(WorkspaceGitHubCredentialStore.class), clock::get);
    private final Map<String, Object> request = new HashMap<>(Map.of("clientId", "tab", "workspaceId", "ws",
            "version", 1, "cwdRelative", "."));
    private final Map<String, Object> row = new HashMap<>(Map.of("number", 3, "headSha", SHA, "title", "title",
            "url", "https://github.com/owner/repo/pull/3", "isDraft", false, "updatedAt", 1710000000000L,
            "ci", Map.of("state", "unconfirmed")));
    private final Map<String, Object> proof = Map.of("protocolVersion", 1, "repositoryId", "internal",
            "repositoryName", "owner/repo", "visibility", "PUBLIC");
    private final Map<String, Object> reply = new HashMap<>(proof);
    private Map<String, Object> sent;
    private int calls;
    private boolean atCapacity;

    @BeforeEach
    void setup() {
        row.put("author", null);
        reply.putAll(Map.of("kind", "preview", "rows", List.of(row), "hasMore", false));
        when(executor.supportsPreview()).thenReturn(true);
        when(executor.preview(any(), any(), any(), any(), any(), any())).thenAnswer(call -> {
            calls++;
            requireCapacity();
            sent = call.getArgument(4);
            return new PreviewResult(new PreviewScope("revision", "git", "generation"), reply);
        });
    }

    private void requireCapacity() {
        if (atCapacity) {
            throw new ManagedAgentException(503, "workspace_files_busy", "Busy");
        }
    }

    private Map<String, Object> read(boolean detail) {
        return service.read("tenant", "actor", request, detail);
    }

    private void open() {
        var summary = read(false);
        assertThat(summary).containsOnlyKeys("version", "previewId", "kind", "observedAt", "remainingMs", "rows", "hasMore")
                .containsEntry("rows", List.of(row)).containsEntry("remainingMs", 60000L);
        assertThat(sent).isEqualTo(Map.of("operation", "preview", "protocolVersion", 1));
        request.putAll(Map.of("previewId", summary.get("previewId"), "headSha", SHA, "number", 3));
        reply.clear();
        reply.putAll(proof);
        reply.putAll(Map.of("kind", "previewChecks", "headSha", SHA, "number", 3,
                "ci", Map.of("state", "confirmed", "value", "pending")));
    }

    @Test
    void disabledAndUnsupportedWorkersNeverDispatch() {
        var disabled = new ManagedGitHubPrPreview(false, executor, null, clock::get);
        assertThat(disabled.available()).isFalse();
        assertThatThrownBy(() -> disabled.read("tenant", "actor", request, false)).isInstanceOf(ManagedAgentException.class);
        verifyNoInteractions(executor);
        when(executor.supportsPreview()).thenReturn(false);
        assertThat(service.available()).isFalse();
        assertThatThrownBy(() -> read(false)).isInstanceOf(ManagedAgentException.class);
        assertThat(calls).isZero();
    }

    @Test
    void bindsDetailWithoutExtendingLifetimeOrExposingProof() {
        open();
        clock.set(TimeUnit.SECONDS.toNanos(42));
        assertThat(read(true)).containsOnlyKeys("version", "previewId", "kind", "observedAt", "remainingMs", "number", "headSha", "ci")
                .containsEntry("ci", reply.get("ci")).containsEntry("remainingMs", 18000L);
        assertThat(sent).isEqualTo(Map.of("operation", "previewChecks", "protocolVersion", 1,
                "repositoryId", "internal", "repositoryName", "owner/repo", "number", 3, "headSha", SHA));
        reply.clear();
        reply.putAll(Map.of("kind", "previewIncomplete", "protocolVersion", 1));
        assertThat(read(true)).containsExactlyInAnyOrderEntriesOf(Map.of("kind", "previewUnavailable", "reason", "incomplete",
                "version", 1, "previewId", request.get("previewId"), "number", 3, "headSha", SHA, "remainingMs", 18000L));
        clock.set(TimeUnit.SECONDS.toNanos(60));
        assertThatThrownBy(() -> read(true)).isInstanceOf(ManagedAgentException.class);
        assertThat(calls).isEqualTo(3);
    }

    @Test
    void rejectsForeignOrMismatchedRequestsAndRevokesOnIdentityLoss() {
        open();
        assertThatThrownBy(() -> service.read("other", "actor", request, true)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.read("tenant", "other", request, true)).isInstanceOf(ManagedAgentException.class);
        Map.of("clientId", "new", "workspaceId", "new", "cwdRelative", "new", "headSha", "b".repeat(40), "number", 4)
                .forEach((key, value) -> {
                    Object previous = request.put(key, value);
                    assertThatThrownBy(() -> read(true)).isInstanceOf(ManagedAgentException.class);
                    request.put(key, previous);
                });
        assertThat(calls).isOne();
        reply.put("repositoryId", "replacement");
        assertThatThrownBy(() -> read(true)).isInstanceOf(ManagedAgentException.class).hasMessageNotContaining("replacement");
        reply.putAll(proof);
        assertThatThrownBy(() -> read(true)).isInstanceOf(ManagedAgentException.class);
        assertThat(calls).isEqualTo(2);
    }

    @Test
    void rejectsUntrustedSelectionsAndInvalidSummaryProofs() {
        request.put("search", "extra");
        assertThatThrownBy(() -> read(false)).isInstanceOf(ManagedAgentException.class);
        request.remove("search");
        assertThat(calls).isZero();
        for (var mutation : List.of(Map.of("visibility", "PRIVATE"), Map.of("hasMore", true),
                Map.of("rows", List.of(row, row)), Map.of("protocolVersion", "1"), Map.of("kind", "previewIncomplete"))) {
            var original = new HashMap<>(reply);
            reply.putAll(mutation);
            assertThatThrownBy(() -> read(false)).isInstanceOf(ManagedAgentException.class);
            reply.putAll(original);
        }
        row.put("url", "https://example.org/owner/repo/pull/3");
        assertThatThrownBy(() -> read(false)).isInstanceOf(ManagedAgentException.class);
        reply.put("rows", List.of());
        assertThat(read(false)).containsEntry("rows", List.of());
    }

    @Test
    void busySummaryDoesNotRevokeAnotherTabsPreviewForTheSameClient() {
        var summary = Map.copyOf(request);
        open();
        atCapacity = true;
        assertThatThrownBy(() -> service.read("tenant", "actor", summary, false))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(409));
        atCapacity = false;
        assertThat(read(true)).containsEntry("kind", "previewChecks");
    }

    @Test
    void busyDetailRevokesOnlyItsOwnPreview() {
        var first = read(false);
        open();
        atCapacity = true;
        assertThatThrownBy(() -> read(true)).isInstanceOf(ManagedAgentException.class);
        atCapacity = false;
        assertThatThrownBy(() -> read(true)).isInstanceOf(ManagedAgentException.class);
        request.put("previewId", first.get("previewId"));
        assertThat(read(true)).containsEntry("kind", "previewChecks");
        assertThat(calls).isEqualTo(4);
    }

    @Test
    void observedRevocationDiscardsTheHandleEvenAfterAccessReturns() {
        open();
        service.revoke("tenant", "actor", "ws");
        assertThatThrownBy(() -> read(true)).isInstanceOf(ManagedAgentException.class);
        assertThat(calls).isOne();
    }

    private Map<String, Object> overlap(boolean detail, boolean fail, Runnable concurrent) throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var first = new AtomicBoolean(true);
        var original = Map.copyOf(request);
        var scope = new PreviewScope("revision", "git", "generation");
        doAnswer(call -> {
            requireCapacity();
            sent = call.getArgument(4);
            var result = new PreviewResult(scope, Map.copyOf(reply));
            if (first.getAndSet(false)) {
                entered.countDown();
                if (!release.await(5, TimeUnit.SECONDS)) {
                    throw new AssertionError("Worker was not released");
                }
                if (fail) {
                    throw new IllegalStateException("Late worker failure");
                }
            }
            return result;
        }).when(executor).preview(any(), any(), any(), any(), any(), any());
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var pending = pool.submit(() -> service.read("tenant", "actor", original, detail));
            try {
                assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                concurrent.run();
            } finally {
                release.countDown();
            }
            return pending.get(5, TimeUnit.SECONDS);
        }
    }

    @Test
    void busySummaryDoesNotCancelAnEarlierInFlightSummary() throws Exception {
        var first = overlap(false, false, () -> {
            atCapacity = true;
            assertThatThrownBy(() -> read(false)).isInstanceOf(ManagedAgentException.class);
        });
        assertThat(first).containsEntry("kind", "preview");
    }

    @Test
    void observedIdentityChangeFencesAnEarlierInFlightSummary() {
        var first = read(false);
        assertThatThrownBy(() -> overlap(false, false, () -> {
            request.putAll(Map.of("previewId", first.get("previewId"), "headSha", SHA, "number", 3));
            doThrow(new ManagedAgentException(409, "workspace_file_scope_changed", "Workspace changed"))
                    .when(executor).preview(any(), any(), any(), any(), any(), any());
            assertThatThrownBy(() -> read(true)).isInstanceOf(ManagedAgentException.class);
        })).hasCauseInstanceOf(ManagedAgentException.class);
    }

    @Test
    void successfulRepositoryChangeFencesAnEarlierSummaryEvenAfterTheNewHandleFails() {
        read(false);
        assertThatThrownBy(() -> overlap(false, false, () -> {
            reply.put("repositoryId", "replacement");
            open();
            atCapacity = true;
            assertThatThrownBy(() -> read(true)).isInstanceOf(ManagedAgentException.class);
        })).hasCauseInstanceOf(ManagedAgentException.class);
    }

    @Test
    void expiredOldHandleSummaryDoesNotRevokeNewerChangedHandle() {
        open();
        reply.clear();
        reply.putAll(proof);
        reply.putAll(Map.of("kind", "preview", "rows", List.of(row), "hasMore", false));
        clock.set(TimeUnit.SECONDS.toNanos(61));
        request.keySet().retainAll(List.of("clientId", "workspaceId", "version", "cwdRelative"));
        String[] newerId = new String[1];
        assertThatThrownBy(() -> overlap(false, false, () -> {
            reply.put("repositoryId", "replacement");
            newerId[0] = (String) service.read("tenant", "actor",
                    Map.of("clientId", "tab", "workspaceId", "ws", "version", 1, "cwdRelative", "."), false)
                    .get("previewId");
        })).hasCauseInstanceOf(ManagedAgentException.class);
        assertThat(newerId[0]).isNotNull();
        reply.clear();
        reply.putAll(proof);
        reply.put("repositoryId", "replacement");
        reply.putAll(Map.of("kind", "previewChecks", "headSha", SHA, "number", 3,
                "ci", Map.of("state", "confirmed", "value", "pending")));
        request.putAll(Map.of("previewId", newerId[0], "headSha", SHA, "number", 3));
        assertThat(read(true)).containsEntry("kind", "previewChecks");
    }

    @Test
    void revocationFencesInFlightSummaryButAllowsNewReads() {
        assertThatThrownBy(() -> overlap(false, false, () -> service.revoke("tenant", "actor", "ws")))
                .hasCauseInstanceOf(ManagedAgentException.class);
        open();
        assertThat(read(true)).containsEntry("kind", "previewChecks");
    }

    @Test
    void lateSummaryFailureDoesNotRevokeNewHandle() {
        assertThatThrownBy(() -> overlap(false, true, this::open)).hasCauseInstanceOf(ManagedAgentException.class);
        assertThat(read(true)).containsEntry("kind", "previewChecks");
    }

    @Test
    void lateDetailFailureDoesNotRevokeNewHandle() {
        var summary = Map.copyOf(request);
        var response = Map.copyOf(reply);
        open();
        assertThatThrownBy(() -> overlap(true, false, () -> {
            service.revoke("tenant", "actor", "ws");
            request.clear();
            request.putAll(summary);
            reply.clear();
            reply.putAll(response);
            open();
        })).hasCauseInstanceOf(ManagedAgentException.class);
        assertThat(read(true)).containsEntry("kind", "previewChecks");
    }

    @Test
    void concurrentDetailScopeChangeAfterTransientFailureStillRevokesSiblingHandles() throws Exception {
        var scope = new PreviewScope("revision", "git", "generation");
        var summaryGithub = new HashMap<>(proof);
        summaryGithub.putAll(Map.of("kind", "preview", "rows", List.of(row), "hasMore", false));
        var previewCalls = new AtomicInteger();
        var detailCalls = new AtomicInteger();
        var d1Started = new CountDownLatch(1);
        var d1Release = new CountDownLatch(1);
        var d2Entered = new CountDownLatch(1);
        var d2Release = new CountDownLatch(1);
        var d1ReleaseOk = new AtomicBoolean();
        var d2ReleaseOk = new AtomicBoolean();
        doAnswer(call -> {
            Map<String, Object> worker = call.getArgument(4);
            previewCalls.incrementAndGet();
            if ("preview".equals(worker.get("operation"))) {
                return new PreviewResult(scope, summaryGithub);
            }
            if (detailCalls.incrementAndGet() == 1) {
                d1Started.countDown();
                d1ReleaseOk.set(d1Release.await(5, TimeUnit.SECONDS));
                throw new ManagedAgentException(503, "workspace_files_busy", "Busy");
            }
            d2Entered.countDown();
            d2ReleaseOk.set(d2Release.await(5, TimeUnit.SECONDS));
            throw new ManagedAgentException(409, "workspace_file_scope_changed", "Workspace scope changed");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        var oldSummary = service.read("tenant", "actor",
                Map.of("clientId", "tab-old", "workspaceId", "ws", "version", 1, "cwdRelative", "."), false);
        var newSummary = service.read("tenant", "actor",
                Map.of("clientId", "tab-new", "workspaceId", "ws", "version", 1, "cwdRelative", "."), false);
        String oldId = (String) oldSummary.get("previewId");
        String newId = (String) newSummary.get("previewId");
        assertThat(service.activeHandles()).isEqualTo(2);
        var newDetail = Map.<String, Object>of("clientId", "tab-new", "workspaceId", "ws", "version", 1,
                "cwdRelative", ".", "previewId", newId, "headSha", SHA, "number", 3);

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            try {
                Future<Map<String, Object>> d1 = pool.submit(
                        () -> service.read("tenant", "actor", newDetail, true));
                assertThat(d1Started.await(5, TimeUnit.SECONDS)).isTrue();
                Future<Map<String, Object>> d2 = pool.submit(
                        () -> service.read("tenant", "actor", newDetail, true));
                assertThat(d2Entered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThat(service.activeHandles()).isEqualTo(2);

                d1Release.countDown();
                assertFuturePreviewUnavailable(d1);
                assertThat(service.activeHandles()).isOne();

                d2Release.countDown();
                assertFuturePreviewUnavailable(d2);
            } finally {
                d1Release.countDown();
                d2Release.countDown();
            }
        }
        assertThat(d1ReleaseOk).isTrue();
        assertThat(d2ReleaseOk).isTrue();
        assertThat(service.activeHandles()).isZero();

        int callsBefore = previewCalls.get();
        var oldDetail = Map.<String, Object>of("clientId", "tab-old", "workspaceId", "ws", "version", 1,
                "cwdRelative", ".", "previewId", oldId, "headSha", SHA, "number", 3);
        assertThatThrownBy(() -> service.read("tenant", "actor", oldDetail, true))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                });
        assertThat(previewCalls.get()).isEqualTo(callsBefore);
    }

    private static void assertFuturePreviewUnavailable(Future<?> future) throws Exception {
        try {
            future.get(5, TimeUnit.SECONDS);
            throw new AssertionError("Expected preview read to fail");
        } catch (ExecutionException failure) {
            assertThat(failure.getCause()).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                assertThat(error.getStatus()).isEqualTo(409);
                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
            });
        }
    }

    @Test
    void reclaimsHandlesThatExpireWhileSummaryIsInFlight() throws Exception {
        for (int i = 0; i < 127; i++) {
            read(false);
        }
        clock.set(TimeUnit.SECONDS.toNanos(59));
        var result = overlap(false, false, () -> {
            read(false);
            clock.set(TimeUnit.SECONDS.toNanos(60));
        });
        assertThat(result).containsEntry("remainingMs", 59000L);
    }

    @Test
    void fullTableDoesNotEvictActiveHandles() {
        for (int i = 0; i < 128; i++) {
            read(false);
        }
        assertThatThrownBy(() -> read(false)).isInstanceOf(ManagedAgentException.class);
        assertThat(calls).isEqualTo(128);
        clock.set(TimeUnit.SECONDS.toNanos(60));
        open();
    }

    @Test
    void lateUnownedDetailScopeChangeFailureDoesNotEvictNewerScopeHandlesCacheOff() throws Exception {
        assertLateDetailFailurePreservesNewerScopeHandles(false);
    }

    @Test
    void lateUnownedDetailScopeChangeFailureDoesNotEvictNewerScopeHandlesCacheOn() throws Exception {
        assertLateDetailFailurePreservesNewerScopeHandles(true);
    }

    private void assertLateDetailFailurePreservesNewerScopeHandles(boolean cacheActive) throws Exception {
        ManagedGitHubPrPreview svc = cacheActive
                ? new ManagedGitHubPrPreview(true, true, true, executor,
                        mock(WorkspaceGitHubCredentialStore.class), clock::get)
                : new ManagedGitHubPrPreview(true, executor, mock(WorkspaceGitHubCredentialStore.class), clock::get);
        var scopeRef = new java.util.concurrent.atomic.AtomicReference<>(new PreviewScope("rev-1", "git", "1:hash1"));
        Map<String, Object> summaryPayload = new HashMap<>(proof);
        summaryPayload.putAll(Map.of("kind", "preview", "rows", List.of(row), "hasMore", false));
        var detailEntered = new CountDownLatch(1);
        var releaseDetail = new CountDownLatch(1);
        var releaseDetailOk = new AtomicBoolean();
        var checksCalls = new AtomicInteger();
        doAnswer(call -> {
            Map<?, ?> worker = call.getArgument(4);
            if ("previewChecks".equals(worker.get("operation"))) {
                int n = checksCalls.incrementAndGet();
                if (n == 1) {
                    detailEntered.countDown();
                    releaseDetailOk.set(releaseDetail.await(5, TimeUnit.SECONDS));
                    throw new ManagedAgentException(409, "workspace_file_scope_changed", "scope changed");
                }
                if (n == 2) {
                    throw new ManagedAgentException(503, "workspace_files_busy", "Busy");
                }
                Map<String, Object> ok = new HashMap<>(proof);
                ok.putAll(Map.of("kind", "previewChecks", "headSha", SHA, "number", 3,
                        "ci", Map.of("state", "confirmed", "value", "pending")));
                return new PreviewResult(scopeRef.get(), ok);
            }
            return new PreviewResult(scopeRef.get(), new HashMap<>(summaryPayload));
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        // 1. Open H_A on rev-1 (sequence = 1).
        Map<String, Object> reqA = new HashMap<>(request);
        reqA.put("clientId", "tabA");
        Map<String, Object> hA = svc.read("tenant", "actorA", reqA, false);
        reqA.putAll(Map.of("previewId", hA.get("previewId"), "headSha", SHA, "number", 3));

        // 2. Scope advances to rev-2 BEFORE D_a starts; actorM opens H_mid on rev-2 (sequence = 2 > H_A.seq).
        scopeRef.set(new PreviewScope("rev-2", "git", "1:hash1"));
        Map<String, Object> reqM = new HashMap<>(request);
        reqM.put("clientId", "tabM");
        if (cacheActive) {
            reqM.put("summaryCacheMode", "prefer");
        }
        Map<String, Object> hM = svc.read("tenant", "actorM", reqM, false);
        reqM.putAll(Map.of("previewId", hM.get("previewId"), "headSha", SHA, "number", 3));
        assertThat(svc.activeHandles()).isEqualTo(2);

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            // 3. D_a starts on H_A (requestGeneration > H_mid.seq) and blocks inside executor.preview.
            Future<Map<String, Object>> daFuture = pool.submit(() -> svc.read("tenant", "actorA", reqA, true));
            assertThat(detailEntered.await(5, TimeUnit.SECONDS)).isTrue();

            // 4. Concurrent D_t on H_A fails transiently, removing H_A only.
            try {
                svc.read("tenant", "actorA", reqA, true);
                throw new AssertionError("transient detail call unexpectedly succeeded");
            } catch (ManagedAgentException e) {
                assertThat(e.getStatus()).isEqualTo(409);
            }
            assertThat(svc.activeHandles()).isEqualTo(1);

            // 5. While D_a still in flight, open post-request handle H_B (cache-on prefer hit may stamp entry gen).
            Map<String, Object> reqB = new HashMap<>(request);
            reqB.put("clientId", "tabB");
            if (cacheActive) {
                reqB.put("summaryCacheMode", "prefer");
            }
            Map<String, Object> hB = svc.read("tenant", "actorB", reqB, false);
            reqB.putAll(Map.of("previewId", hB.get("previewId"), "headSha", SHA, "number", 3));
            int handlesAfterNew = svc.activeHandles();
            int cacheAfterNew = svc.cacheSize();

            releaseDetail.countDown();
            Throwable daFailure = null;
            try {
                daFuture.get(5, TimeUnit.SECONDS);
            } catch (ExecutionException e) {
                daFailure = e.getCause();
            }
            assertThat(releaseDetailOk.get()).isTrue();
            assertThat(daFailure).isInstanceOf(ManagedAgentException.class);
            assertThat(svc.activeHandles()).isEqualTo(handlesAfterNew).isGreaterThanOrEqualTo(2);
            assertThat(svc.cacheSize()).isEqualTo(cacheAfterNew);
            if (!cacheActive) {
                assertThat(svc.cacheSize()).isZero();
            } else {
                assertThat(svc.cacheSize()).isGreaterThanOrEqualTo(1);
            }

            // Both H_mid and H_B remain usable for detail checks.
            Map<String, Object> detailM = new HashMap<>(reqM);
            detailM.remove("summaryCacheMode");
            Map<String, Object> detailB = new HashMap<>(reqB);
            detailB.remove("summaryCacheMode");
            assertThat(svc.read("tenant", "actorM", detailM, true)).containsEntry("kind", "previewChecks");
            assertThat(svc.read("tenant", "actorB", detailB, true)).containsEntry("kind", "previewChecks");
        } finally {
            releaseDetail.countDown();
        }
    }
}
