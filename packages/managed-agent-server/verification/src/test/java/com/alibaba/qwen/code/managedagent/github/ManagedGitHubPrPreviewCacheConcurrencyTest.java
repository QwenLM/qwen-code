package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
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

class ManagedGitHubPrPreviewCacheConcurrencyTest {
    private static final String SHA = "b".repeat(40);
    private static final String GIT_A = "1".repeat(64);

    private final WorkspaceGitHubExecutor executor = mock(WorkspaceGitHubExecutor.class);
    private final WorkspaceGitHubCredentialStore credentials = mock(WorkspaceGitHubCredentialStore.class);
    private final AtomicLong clock = new AtomicLong();
    private final AtomicReference<PreviewScope> currentScope = new AtomicReference<>(
            new PreviewScope("rev-1", GIT_A, "1:hash1"));
    private final AtomicReference<String> repositoryId = new AtomicReference<>("repo-1");
    private final AtomicReference<String> repositoryName = new AtomicReference<>("owner/repo");
    private final AtomicReference<String> visibility = new AtomicReference<>("PUBLIC");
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
                return checksResult(currentScope.get(), repositoryId.get(), repositoryName.get(), visibility.get());
            }
            return summaryResult(currentScope.get(), repositoryId.get(), repositoryName.get(), visibility.get(), "PR");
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
                "previewId", previewId, "number", 7, "headSha", SHA);
    }

    @Test
    void revokesLeaveZeroEpochBucketsWhenDisabledOrIdleAndIgnoreOversizedWorkspaceIds() {
        var disabled = new ManagedGitHubPrPreview(false, false, false, executor, credentials, clock::get);
        for (int i = 0; i < 2000; i++) {
            disabled.revoke("t", "a", "missing-" + i);
            service.revoke("t", "a", "missing-" + i);
        }
        service.revoke("t", "a", null);
        service.revoke("t", "a", "");
        service.revoke("t", "a", "x".repeat(129));
        service.revoke("t", "a", "x".repeat(4096));
        assertThat(disabled.cacheSize()).isZero();
        assertThat(disabled.epochBucketCount()).isZero();
        assertThat(service.cacheSize()).isZero();
        assertThat(service.epochBucketCount()).isZero();

        service.read("t", "a", negotiated("ws", ".", "tab", "prefer"), false);
        assertThat(service.cacheSize()).isOne();
        assertThat(service.epochBucketCount()).isZero();
        service.revoke("t", "a", "ws");
        assertThat(service.cacheSize()).isZero();
        assertThat(service.epochBucketCount()).isZero();

        String codePointOversized = "x".repeat(129);
        String lengthOversized = "y".repeat(257);
        var cache = new ManagedGitHubPrPreviewCache();
        var preview = new ManagedGitHubPrPreview(true, true, executor, credentials, clock::get, cache);
        var scope = currentScope.get();
        for (String wsId : List.of(codePointOversized, lengthOversized, "ws-normal")) {
            var localScope = ManagedGitHubPrPreviewCache.localScopeKey("t", "a", wsId, ".", scope);
            var entry = ManagedGitHubPrPreviewCache.createEntry(localScope, scope, "repo-1", "owner/repo",
                    List.of(), Map.of(), false, 0L, TimeUnit.SECONDS.toNanos(60), 1L, 1L, 1L);
            var t = cache.captureEpoch("t", "a", wsId);
            assertThat(cache.put(entry, t, 0L)).isTrue();
            cache.releaseTicket(t);
        }
        var holder = cache.captureEpoch("t", "a", codePointOversized);
        assertThat(preview.cacheSize()).isEqualTo(3);

        preview.revoke("t", "a", codePointOversized);
        preview.revoke("t", "a", lengthOversized);
        assertThat(preview.cacheSize()).isEqualTo(3);
        assertThat(cache.isEpochUnchanged(holder)).isTrue();

        preview.revoke("t", "a", "ws-normal");
        assertThat(preview.cacheSize()).isEqualTo(2);
        assertThat(cache.isEpochUnchanged(holder)).isTrue();
        cache.releaseTicket(holder);
        assertThat(preview.epochBucketCount()).isZero();
    }

    @Test
    void concurrentRefreshReplacingRepoSucceedsAgainstPreferHitHandleStampedWithEntryGeneration() throws Exception {
        service.read("t", "a", negotiated("ws", ".", "tab", "prefer"), false);

        var refreshEntered = new CountDownLatch(1);
        var releaseRefresh = new CountDownLatch(1);
        var releaseRefreshOk = new AtomicBoolean();
        doAnswer(call -> {
            refreshEntered.countDown();
            releaseRefreshOk.set(releaseRefresh.await(5, TimeUnit.SECONDS));
            return summaryResult(currentScope.get(), "repo-2", "owner/repo", "PUBLIC", "Recreated");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> refreshFuture = pool.submit(
                    () -> service.read("t", "a", negotiated("ws", ".", "tab", "refresh"), false));
            Map<String, Object> hit;
            try {
                assertThat(refreshEntered.await(5, TimeUnit.SECONDS)).isTrue();
                hit = service.read("t", "a", negotiated("ws", ".", "tab", "prefer"), false);
                assertThat(hit).containsEntry("fromCache", true);
            } finally {
                releaseRefresh.countDown();
            }
            var refreshed = refreshFuture.get(5, TimeUnit.SECONDS);
            assertThat(refreshed).containsEntry("fromCache", false);

            assertThatThrownBy(() -> service.read("t", "a", detail("ws", ".", "tab", hit.get("previewId")), true))
                    .isInstanceOf(ManagedAgentException.class);
            assertThat(releaseRefreshOk.get()).isTrue();
        }

        var nextHit = service.read("t", "a", negotiated("ws", ".", "tab", "prefer"), false);
        assertThat(nextHit).containsEntry("fromCache", true);
        @SuppressWarnings("unchecked")
        var rows = (List<Map<String, Object>>) nextHit.get("rows");
        assertThat(rows.getFirst().get("title")).isEqualTo("Recreated");
    }

    @Test
    void concurrentPreviewChecksInvalidationRevokesPreferHitHandleStampedWithEntryGeneration() throws Exception {
        var cold = service.read("t", "a", negotiated("ws", ".", "tab", "prefer"), false);

        var checksEntered = new CountDownLatch(1);
        var releaseChecks = new CountDownLatch(1);
        var releaseChecksOk = new AtomicBoolean();
        doAnswer(call -> {
            checksEntered.countDown();
            releaseChecksOk.set(releaseChecks.await(5, TimeUnit.SECONDS));
            return checksResult(currentScope.get(), "repo-1", "owner/repo", "PRIVATE");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> checksFuture = pool.submit(
                    () -> service.read("t", "a", detail("ws", ".", "tab", cold.get("previewId")), true));
            Map<String, Object> hit;
            try {
                assertThat(checksEntered.await(5, TimeUnit.SECONDS)).isTrue();
                hit = service.read("t", "a", negotiated("ws", ".", "tab", "prefer"), false);
                assertThat(hit).containsEntry("fromCache", true);
            } finally {
                releaseChecks.countDown();
            }
            assertThatThrownBy(() -> checksFuture.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(service.cacheSize()).isZero();
            assertThat(service.activeHandles()).isZero();
            assertThatThrownBy(() -> service.read("t", "a", detail("ws", ".", "tab", hit.get("previewId")), true))
                    .isInstanceOf(ManagedAgentException.class);
            assertThat(releaseChecksOk.get()).isTrue();
        }
    }

    @Test
    void stalePreferHitDoesNotEvictNewerLiveLegacyHandle() throws Exception {
        service.read("t", "a", negotiated("ws", ".", "tab", "prefer"), false);

        var secondProbeEntered = new CountDownLatch(1);
        var releaseSecondProbe = new CountDownLatch(1);
        var probes = new AtomicInteger();
        var releaseSecondProbeOk = new AtomicBoolean();
        doAnswer(call -> {
            if (probes.incrementAndGet() == 2) {
                secondProbeEntered.countDown();
                releaseSecondProbeOk.set(releaseSecondProbe.await(5, TimeUnit.SECONDS));
            }
            return currentScope.get();
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return checksResult(currentScope.get(), "repo-2", "owner/repo", "PUBLIC");
            }
            return summaryResult(currentScope.get(), "repo-2", "owner/repo", "PUBLIC", "NewerLegacy");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> staleHitFuture = pool.submit(
                    () -> service.read("t", "a", negotiated("ws", ".", "tab", "prefer"), false));
            Map<String, Object> newerLegacy;
            try {
                assertThat(secondProbeEntered.await(5, TimeUnit.SECONDS)).isTrue();
                newerLegacy = service.read("t", "a", legacy("ws", ".", "tab"), false);
            } finally {
                releaseSecondProbe.countDown();
            }
            assertThatThrownBy(() -> staleHitFuture.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(service.cacheSize()).isZero();
            assertThat(service.read("t", "a", detail("ws", ".", "tab", newerLegacy.get("previewId")), true))
                    .containsEntry("kind", "previewChecks");
            assertThat(releaseSecondProbeOk.get()).isTrue();
        }
    }

    @Test
    void classifyFailureRevokesOnRuntimeBrokerUnsupportedAndTerminalWorkspaceDenialCodes() throws Exception {
        List<RuntimeException> terminalFailures = List.of(
                new ManagedAgentException(404, "workspace_not_found", "Not found"),
                new ManagedAgentException(403, "workspace_forbidden", "Forbidden workspace"),
                LocalWorkspaceFiles.unsupported(),
                new ManagedAgentException(409, "workspace_files_disabled", "Disabled"),
                new ManagedAgentException(409, "workspace_unavailable", "Unavailable"),
                new ManagedAgentException(403, "runtime_node_forbidden", "Forbidden"),
                new ManagedAgentException(409, "workspace_shared_directory", "Shared"),
                new ManagedAgentException(403, "actor_scope_mismatch", "Mismatch"),
                new RuntimeBrokerException(409, "workspace_files_disabled", "Broker disabled", false));

        for (int i = 0; i < terminalFailures.size(); i++) {
            String wsId = "ws-" + i;
            var localService = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
            doAnswer(call -> {
                @SuppressWarnings("unchecked")
                Map<String, Object> req = call.getArgument(4);
                if ("previewChecks".equals(req.get("operation"))) {
                    return checksResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC");
                }
                return summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC", "Ok");
            }).when(executor).preview(any(), any(), any(), any(), any(), any());
            var openA = localService.read("t", "actorA", negotiated(wsId, ".", "tab", "prefer"), false);
            localService.read("t", "actorB", negotiated(wsId, ".", "tab", "prefer"), false);
            assertThat(localService.cacheSize()).isEqualTo(2);
            assertThat(localService.activeHandles()).isEqualTo(2);

            RuntimeException failure = terminalFailures.get(i);
            var earlierEntered = new CountDownLatch(1);
            var releaseEarlier = new CountDownLatch(1);
            var releaseEarlierOk = new AtomicBoolean();
            doAnswer(call -> {
                @SuppressWarnings("unchecked")
                Map<String, Object> req = call.getArgument(4);
                if ("previewChecks".equals(req.get("operation"))) {
                    return checksResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC");
                }
                if ("earlier".equals(((WorkspaceSelection) call.getArgument(2)).cwdRelative())) {
                    earlierEntered.countDown();
                    releaseEarlierOk.set(releaseEarlier.await(5, TimeUnit.SECONDS));
                    return summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC", "Earlier");
                }
                throw failure;
            }).when(executor).preview(any(), any(), any(), any(), any(), any());

            try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
                Future<?> earlierActorA = pool.submit(() -> localService.read("t", "actorA",
                        negotiated(wsId, "earlier", "tab-earlier", "refresh"), false));
                try {
                    assertThat(earlierEntered.await(5, TimeUnit.SECONDS)).isTrue();
                    assertThatThrownBy(() -> localService.read("t", "actorA",
                            negotiated(wsId, ".", "tab", "refresh"), false))
                            .isInstanceOf(ManagedAgentException.class);
                } finally {
                    releaseEarlier.countDown();
                }
                assertThatThrownBy(() -> earlierActorA.get(5, TimeUnit.SECONDS))
                        .as("pending removal for WORKSPACE_DENIED on %s", failure)
                        .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                    assertThat(error.getStatus()).isEqualTo(409);
                                    assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                                }));
                assertThat(releaseEarlierOk.get()).isTrue();
            }

            assertThat(localService.activeHandles())
                    .as("handle removal for WORKSPACE_DENIED on %s", failure)
                    .isEqualTo(1);
            assertThat(localService.cacheSize())
                    .as("terminal failure %s should revoke actorA only", failure.getMessage())
                    .isEqualTo(1);
            assertThatThrownBy(() -> localService.read("t", "actorA",
                    detail(wsId, ".", "tab", openA.get("previewId")), true))
                    .isInstanceOf(ManagedAgentException.class);
            assertThat(localService.read("t", "actorB", negotiated(wsId, ".", "tab", "prefer"), false))
                    .containsEntry("fromCache", true);
        }
    }

    @Test
    void scopeChangedAndProofInvalidatedRevokeAcrossActorsAndMonorepoSiblingSubdirs() {
        var rootA = service.read("t", "actorA", negotiated("ws-mono", ".", "tab", "prefer"), false);
        service.read("t", "actorA", negotiated("ws-mono", "packages/sub", "tab", "prefer"), false);
        service.read("t", "actorB", negotiated("ws-mono", ".", "tab", "prefer"), false);
        service.read("t", "actorB", negotiated("ws-other", ".", "tab", "prefer"), false);
        assertThat(service.cacheSize()).isEqualTo(4);

        doAnswer(call -> {
            throw new ManagedAgentException(409, "workspace_file_scope_changed", "Scope changed");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        assertThatThrownBy(() -> service.read("t", "actorA",
                detail("ws-mono", ".", "tab", rootA.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(service.cacheSize()).isEqualTo(1);
        assertThat(service.read("t", "actorB", negotiated("ws-other", ".", "tab", "prefer"), false))
                .containsEntry("fromCache", true);
    }

    @Test
    void sharedWorkspaceActorARepoReplacementOrProofInvalidationFencesConcurrentActorB() throws Exception {
        service.read("t", "actorA", negotiated("ws-shared", ".", "tab", "prefer"), false);
        var actorBOpen = service.read("t", "actorB", negotiated("ws-shared", ".", "tab", "prefer"), false);
        String actorBPreviewId = (String) actorBOpen.get("previewId");
        assertThat(service.cacheSize()).isEqualTo(2);
        assertThat(service.activeHandles()).isEqualTo(2);

        var actorBProbeEntered = new CountDownLatch(1);
        var releaseActorB = new CountDownLatch(1);
        var releaseActorBOk = new AtomicBoolean();
        doAnswer(call -> {
            if ("actorB".equals(call.getArgument(1))) {
                actorBProbeEntered.countDown();
                releaseActorBOk.set(releaseActorB.await(5, TimeUnit.SECONDS));
            }
            return currentScope.get();
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        doAnswer(call -> summaryResult(currentScope.get(), "repo-2", "owner/repo", "PUBLIC", "Replaced"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> actorBHit = pool.submit(
                    () -> service.read("t", "actorB", negotiated("ws-shared", ".", "tab-b", "prefer"), false));
            try {
                assertThat(actorBProbeEntered.await(5, TimeUnit.SECONDS)).isTrue();
                var actorARefresh = service.read(
                        "t", "actorA", negotiated("ws-shared", ".", "tab-a", "refresh"), false);
                assertThat(actorARefresh).containsEntry("fromCache", false);
            } finally {
                releaseActorB.countDown();
            }
            assertThatThrownBy(() -> actorBHit.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseActorBOk.get()).isTrue();
        }
        assertThat(service.cacheSize()).isOne();
        assertThat(service.epochBucketCount()).isZero();
        assertThat(service.activeHandles()).isOne();
        assertThatThrownBy(() -> service.read("t", "actorB",
                detail("ws-shared", ".", "tab", actorBPreviewId), true))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                });
    }

    @Test
    void olderSlowColdFillRejectedWhenNewerColdFillFromAnotherClientReplacedRepo() throws Exception {
        var slowEntered = new CountDownLatch(1);
        var releaseSlow = new CountDownLatch(1);
        var calls = new AtomicInteger();
        var releaseSlowOk = new AtomicBoolean();
        doAnswer(call -> {
            int n = calls.incrementAndGet();
            if (n == 1) {
                slowEntered.countDown();
                releaseSlowOk.set(releaseSlow.await(5, TimeUnit.SECONDS));
                return summaryResult(currentScope.get(), "repo-old", "owner/repo", "PUBLIC", "StaleR1");
            }
            return summaryResult(currentScope.get(), "repo-new", "owner/repo", "PUBLIC", "FreshR2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> slowA = pool.submit(
                    () -> service.read("t", "actorA", negotiated("ws", ".", "client-A", "prefer"), false));
            try {
                assertThat(slowEntered.await(5, TimeUnit.SECONDS)).isTrue();
                var fastB = service.read("t", "actorB", negotiated("ws", ".", "client-B", "refresh"), false);
                assertThat(fastB).containsEntry("fromCache", false);
            } finally {
                releaseSlow.countDown();
            }
            assertThatThrownBy(() -> slowA.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseSlowOk.get()).isTrue();
        }
        assertThat(service.activeHandles()).isEqualTo(1);
        var hit = service.read("t", "actorB", negotiated("ws", ".", "client-B", "prefer"), false);
        assertThat(hit).containsEntry("fromCache", true);
        @SuppressWarnings("unchecked")
        var rows = (List<Map<String, Object>>) hit.get("rows");
        assertThat(rows.getFirst().get("title")).isEqualTo("FreshR2");
    }

    @Test
    void latePreRotationScopeChangedFailureDoesNotEvictPostRotationCacheOrAbortNewRead() throws Exception {
        service.read("t", "a", negotiated("ws", ".", "tab-init", "prefer"), false);

        var oldEntered = new CountDownLatch(1);
        var releaseOld = new CountDownLatch(1);
        var postHitEntered = new CountDownLatch(1);
        var releasePostHit = new CountDownLatch(1);
        var probeSeq = new AtomicInteger();

        var releaseOldOk = new AtomicBoolean();
        var releasePostHitOk = new AtomicBoolean();
        doAnswer(call -> {
            int n = probeSeq.incrementAndGet();
            if (n == 1) {
                return currentScope.get();
            }
            if (n == 2) {
                oldEntered.countDown();
                releaseOldOk.set(releaseOld.await(5, TimeUnit.SECONDS));
                return new PreviewScope("rev-1", GIT_A, "2:hash2");
            }
            if (n == 3) {
                postHitEntered.countDown();
                releasePostHitOk.set(releasePostHit.await(5, TimeUnit.SECONDS));
                return currentScope.get();
            }
            return currentScope.get();
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> preRotationHit = pool.submit(
                    () -> service.read("t", "a", negotiated("ws", ".", "tab-old", "prefer"), false));
            Future<Map<String, Object>> postRotationConcurrentHit = null;
            try {
                assertThat(oldEntered.await(5, TimeUnit.SECONDS)).isTrue();
                service.revoke("t", null, "ws");
                currentScope.set(new PreviewScope("rev-1", GIT_A, "2:hash2"));

                var postCold = service.read("t", "a", negotiated("ws", ".", "tab-new", "prefer"), false);
                assertThat(postCold).containsEntry("fromCache", false);
                assertThat(service.cacheSize()).isOne();

                postRotationConcurrentHit = pool.submit(
                        () -> service.read("t", "a", negotiated("ws", ".", "tab-cur", "prefer"), false));
                assertThat(postHitEntered.await(5, TimeUnit.SECONDS)).isTrue();
            } finally {
                releaseOld.countDown();
            }

            assertThatThrownBy(() -> preRotationHit.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            releasePostHit.countDown();

            var postHit = postRotationConcurrentHit.get(5, TimeUnit.SECONDS);
            assertThat(postHit).containsEntry("fromCache", true);
            assertThat(service.cacheSize()).isOne();
            assertThat(service.epochBucketCount()).isZero();
            assertThat(releaseOldOk.get()).isTrue();
            assertThat(releasePostHitOk.get()).isTrue();
        }
    }

    @Test
    void clientIdEnforcesUnicodeCodePointLimit() {
        String maxValidEmoji = "\uD83D\uDE00".repeat(256);
        String tooManyEmoji = "\uD83D\uDE00".repeat(257);
        assertThat(service.read("t", "a", legacy("ws", ".", maxValidEmoji), false))
                .containsEntry("kind", "preview");
        assertThatThrownBy(() -> service.read("t", "a", legacy("ws", ".", tooManyEmoji), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(400);
                    assertThat(e.getCode()).isEqualTo("invalid_request");
                });

        String maxValidBmp = "中".repeat(256);
        String tooManyBmp = "中".repeat(257);
        assertThat(maxValidBmp.length()).isLessThanOrEqualTo(512);
        assertThat(tooManyBmp.length()).isLessThanOrEqualTo(512);
        assertThat(service.read("t", "a", legacy("ws", ".", maxValidBmp), false))
                .containsEntry("kind", "preview");
        assertThatThrownBy(() -> service.read("t", "a", legacy("ws", ".", tooManyBmp), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(400);
                    assertThat(e.getCode()).isEqualTo("invalid_request");
                });
        assertThatThrownBy(() -> service.read("t", "a", legacy("ws", ".", "a".repeat(513)), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(400);
                    assertThat(e.getCode()).isEqualTo("invalid_request");
                });
    }

    @Test
    void siblingSubdirEpochBumpDoesNotSuppressRepoAProvingPrivate() throws Exception {
        doAnswer(call -> {
            WorkspaceSelection sel = call.getArgument(2);
            if ("sub-b".equals(sel.cwdRelative())) {
                return summaryResult(currentScope.get(), "repo-b", "owner/repo-b", "PUBLIC", "RepoB");
            }
            return summaryResult(currentScope.get(), "repo-a", "owner/repo-a", "PUBLIC", "RepoA");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        service.read("t", "actorA", negotiated("ws", "sub-a", "tab", "prefer"), false);
        service.read("t", "actorB", negotiated("ws", "sub-b", "tab", "prefer"), false);
        assertThat(service.cacheSize()).isEqualTo(2);

        var repoAEntered = new CountDownLatch(1);
        var releaseRepoA = new CountDownLatch(1);
        var releaseRepoAOk = new AtomicBoolean();
        doAnswer(call -> {
            WorkspaceSelection sel = call.getArgument(2);
            if ("sub-a".equals(sel.cwdRelative())) {
                repoAEntered.countDown();
                releaseRepoAOk.set(releaseRepoA.await(5, TimeUnit.SECONDS));
                return summaryResult(currentScope.get(), "repo-a", "owner/repo-a", "PRIVATE", "PrivateA");
            }
            return summaryResult(currentScope.get(), "repo-b", "owner/repo-b", "PRIVATE", "PrivateB");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> repoARefresh = pool.submit(
                    () -> service.read("t", "actorA", negotiated("ws", "sub-a", "tab-2", "refresh"), false));
            try {
                assertThat(repoAEntered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThatThrownBy(() -> service.read(
                        "t", "actorB", negotiated("ws", "sub-b", "tab-2", "refresh"), false))
                        .isInstanceOf(ManagedAgentException.class);
                assertThat(service.cacheSize()).isEqualTo(1);
            } finally {
                releaseRepoA.countDown();
            }
            assertThatThrownBy(() -> repoARefresh.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseRepoAOk.get()).isTrue();
        }
        assertThat(service.cacheSize()).isZero();
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void detailPrivateAfterHandleRemovedOrExpiredStillRevokesActorBCacheAndHandles() throws Exception {
        var handleA = service.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);
        var handleB = service.read("t", "actorB", negotiated("ws", ".", "tab-b", "prefer"), false);
        assertThat(service.cacheSize()).isEqualTo(2);

        var checksEntered = new CountDownLatch(1);
        var releaseChecks = new CountDownLatch(1);
        var checkCalls = new AtomicInteger();
        var releaseChecksOk = new AtomicBoolean();
        doAnswer(call -> {
            if (checkCalls.incrementAndGet() == 1) {
                checksEntered.countDown();
                releaseChecksOk.set(releaseChecks.await(5, TimeUnit.SECONDS));
                return checksResult(currentScope.get(), "repo-1", "owner/repo", "PRIVATE");
            }
            throw new ManagedAgentException(503, "workspace_files_busy", "Transient busy");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> privateCheck = pool.submit(
                    () -> service.read("t", "actorA", detail("ws", ".", "tab-a", handleA.get("previewId")), true));
            try {
                assertThat(checksEntered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThatThrownBy(() -> service.read(
                        "t", "actorA", detail("ws", ".", "tab-a", handleA.get("previewId")), true))
                        .isInstanceOf(ManagedAgentException.class);
                assertThat(service.cacheSize()).isEqualTo(2);
            } finally {
                releaseChecks.countDown();
            }
            assertThatThrownBy(() -> privateCheck.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseChecksOk.get()).isTrue();
        }
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();
        assertThatThrownBy(() -> service.read("t", "actorB", detail("ws", ".", "tab-b", handleB.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void earlierStartedPreviewChecksProvingPrivateStillRevokesLaterSameRepoEntry() throws Exception {
        var handleA = service.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);

        var checksEntered = new CountDownLatch(1);
        var releaseChecks = new CountDownLatch(1);
        var releaseChecksOk = new AtomicBoolean();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                checksEntered.countDown();
                releaseChecksOk.set(releaseChecks.await(5, TimeUnit.SECONDS));
                return checksResult(currentScope.get(), "repo-1", "owner/repo", "PRIVATE");
            }
            return summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC", "FetchedBeforeFlip");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> earlierCheck = pool.submit(
                    () -> service.read("t", "actorA", detail("ws", ".", "tab-a", handleA.get("previewId")), true));
            Map<String, Object> laterRefresh;
            try {
                assertThat(checksEntered.await(5, TimeUnit.SECONDS)).isTrue();
                laterRefresh = service.read("t", "actorB", negotiated("ws", ".", "tab-b", "refresh"), false);
                assertThat(laterRefresh).containsEntry("fromCache", false);
                assertThat(service.cacheSize()).isEqualTo(2);
            } finally {
                releaseChecks.countDown();
            }
            assertThatThrownBy(() -> earlierCheck.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(service.cacheSize()).isZero();
            assertThat(service.activeHandles()).isZero();
            assertThatThrownBy(() -> service.read(
                    "t", "actorB", detail("ws", ".", "tab-b", laterRefresh.get("previewId")), true))
                    .isInstanceOf(ManagedAgentException.class);
            assertThat(releaseChecksOk.get()).isTrue();
        }
    }

    @Test
    void summaryScopeChangedFallsBackToLiveHandleWhenCacheEntryWasLruEvicted() {
        var smallCache = new ManagedGitHubPrPreview(true, true, executor, credentials, clock::get,
                new ManagedGitHubPrPreviewCache(1, 16 * 1024 * 1024, 2 * 1024 * 1024));
        smallCache.read("t", "actorA", negotiated("ws-mono", ".", "tab-1", "prefer"), false);
        smallCache.read("t", "actorB", negotiated("ws-mono", "packages/sub", "tab-2", "prefer"), false);
        assertThat(smallCache.cacheSize()).isOne();

        doAnswer(call -> {
            throw new ManagedAgentException(409, "workspace_file_scope_changed", "Scope changed");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        assertThatThrownBy(() -> smallCache.read("t", "actorA", negotiated("ws-mono", ".", "tab-3", "refresh"), false))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(smallCache.cacheSize()).isZero();
        assertThat(smallCache.activeHandles()).isZero();
    }

    @Test
    void crossTabRepoReplacementEvictsStaleTabHandleAndLegacyLiveReadEvictsStaleCache() {
        var tab1 = service.read("t", "actorA", negotiated("ws", ".", "tab-1", "prefer"), false);
        var tab2 = service.read("t", "actorA", negotiated("ws", ".", "tab-2", "prefer"), false);
        assertThat(tab1.get("previewId")).isNotEqualTo(tab2.get("previewId"));
        assertThat(service.activeHandles()).isEqualTo(2);

        repositoryId.set("repo-2");
        var refreshed = service.read("t", "actorA", negotiated("ws", ".", "tab-1", "refresh"), false);
        assertThat(refreshed).containsEntry("fromCache", false);
        assertThat(service.activeHandles()).isEqualTo(1);
        assertThatThrownBy(() -> service.read("t", "actorA", detail("ws", ".", "tab-2", tab2.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);

        repositoryId.set("repo-3");
        var legacyLive = service.read("t", "actorB", legacy("ws", ".", "legacy-tab"), false);
        assertThat(legacyLive).doesNotContainKeys("fromCache", "cachedAt");
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isEqualTo(1);
        assertThatThrownBy(() -> service.read(
                "t", "actorA", detail("ws", ".", "tab-1", refreshed.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void monorepoSlowSubdirColdFillRejectedAfterFastRootCachedReplacedRepo() throws Exception {
        var subEntered = new CountDownLatch(1);
        var releaseSub = new CountDownLatch(1);
        var releaseSubOk = new AtomicBoolean();
        doAnswer(call -> {
            WorkspaceSelection sel = call.getArgument(2);
            if ("packages/sub".equals(sel.cwdRelative())) {
                subEntered.countDown();
                releaseSubOk.set(releaseSub.await(5, TimeUnit.SECONDS));
                return summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC", "StaleSub");
            }
            return summaryResult(currentScope.get(), "repo-2", "owner/repo", "PUBLIC", "FreshRoot");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> slowSub = pool.submit(
                    () -> service.read("t", "actorA", negotiated("ws", "packages/sub", "tab-sub", "prefer"), false));
            try {
                assertThat(subEntered.await(5, TimeUnit.SECONDS)).isTrue();
                var fastRoot = service.read("t", "actorB", negotiated("ws", ".", "tab-root", "prefer"), false);
                assertThat(fastRoot).containsEntry("fromCache", false);
            } finally {
                releaseSub.countDown();
            }
            assertThatThrownBy(() -> slowSub.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseSubOk.get()).isTrue();
        }
        assertThat(service.cacheSize()).isOne();
        assertThat(service.activeHandles()).isOne();
    }

    @Test
    void legacySummaryObservingPrivateAfterNonRotationPendingClearStillRevokesCachedRepo() throws Exception {
        service.read("t", "actorA", negotiated("ws", ".", "tab-1", "prefer"), false);

        var legacyEntered = new CountDownLatch(1);
        var releaseLegacy = new CountDownLatch(1);
        var calls = new AtomicInteger();
        var releaseLegacyOk = new AtomicBoolean();
        doAnswer(call -> {
            int n = calls.incrementAndGet();
            if (n == 1) {
                legacyEntered.countDown();
                releaseLegacyOk.set(releaseLegacy.await(5, TimeUnit.SECONDS));
                return summaryResult(currentScope.get(), "repo-1", "owner/repo", "PRIVATE", "TurnedPrivate");
            }
            if (n == 2) {
                throw new ManagedAgentException(409, "workspace_file_scope_changed", "Transient non-rotation clear");
            }
            return summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC", "CachedBeforePrivate");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> legacyPrivate = pool.submit(
                    () -> service.read("t", "actorA", legacy("ws", ".", "legacy-tab"), false));
            Map<String, Object> cachedLater;
            try {
                assertThat(legacyEntered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThatThrownBy(() -> service.read(
                        "t", "actorA", negotiated("ws", ".", "tab-clear", "refresh"), false))
                        .isInstanceOf(ManagedAgentException.class);
                cachedLater = service.read("t", "actorB", negotiated("ws", ".", "tab-b", "prefer"), false);
                assertThat(cachedLater).containsEntry("fromCache", false);
                assertThat(service.cacheSize()).isOne();
            } finally {
                releaseLegacy.countDown();
            }
            assertThatThrownBy(() -> legacyPrivate.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(service.cacheSize()).isZero();
            assertThat(service.activeHandles()).isZero();
            assertThatThrownBy(() -> service.read(
                    "t", "actorB", detail("ws", ".", "tab-b", cachedLater.get("previewId")), true))
                    .isInstanceOf(ManagedAgentException.class);
            assertThat(releaseLegacyOk.get()).isTrue();
        }
        assertThat(service.epochBucketCount()).isZero();
    }

    @Test
    void staleSummaryScopeChangedAfterRepoSwitchDoesNotStealNewRepoIdOrEvictNewCache() throws Exception {
        var slowEntered = new CountDownLatch(1);
        var releaseSlow = new CountDownLatch(1);
        var calls = new AtomicInteger();
        var releaseSlowOk = new AtomicBoolean();
        doAnswer(call -> {
            if (calls.incrementAndGet() == 1) {
                slowEntered.countDown();
                releaseSlowOk.set(releaseSlow.await(5, TimeUnit.SECONDS));
                throw new ManagedAgentException(409, "workspace_file_scope_changed", "Stale R1 scope changed");
            }
            return summaryResult(currentScope.get(), "repo-2", "owner/repo", "PUBLIC", "FreshR2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> staleSummary = pool.submit(
                    () -> service.read("t", "actorA", negotiated("ws", ".", "tab-1", "prefer"), false));
            Map<String, Object> freshR2;
            try {
                assertThat(slowEntered.await(5, TimeUnit.SECONDS)).isTrue();
                freshR2 = service.read("t", "actorB", negotiated("ws", ".", "tab-2", "refresh"), false);
                assertThat(freshR2).containsEntry("fromCache", false);
            } finally {
                releaseSlow.countDown();
            }
            assertThatThrownBy(() -> staleSummary.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(service.cacheSize()).isOne();
            assertThat(service.activeHandles()).isOne();
            var hitR2 = service.read("t", "actorB", negotiated("ws", ".", "tab-3", "prefer"), false);
            assertThat(hitR2).containsEntry("fromCache", true);
            assertThat(releaseSlowOk.get()).isTrue();
        }
    }

    @Test
    void staleDetailOnOldRepoHandleDoesNotEvictNewerReplacementRepo() throws Exception {
        var handle1 = service.read("t", "actorA", negotiated("ws", ".", "tab-1", "prefer"), false);

        var detailEntered = new CountDownLatch(1);
        var releaseDetail = new CountDownLatch(1);
        var releaseDetailOk = new AtomicBoolean();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                detailEntered.countDown();
                releaseDetailOk.set(releaseDetail.await(5, TimeUnit.SECONDS));
                throw new ManagedAgentException(409, "workspace_file_scope_changed", "Old handle repo-1 changed");
            }
            return summaryResult(currentScope.get(), "repo-2", "owner/repo", "PUBLIC", "FreshRepo2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> staleDetail = pool.submit(
                    () -> service.read("t", "actorA", detail("ws", ".", "tab-1", handle1.get("previewId")), true));
            Map<String, Object> freshRepo2;
            try {
                assertThat(detailEntered.await(5, TimeUnit.SECONDS)).isTrue();
                freshRepo2 = service.read("t", "actorB", negotiated("ws", ".", "tab-2", "refresh"), false);
                assertThat(freshRepo2).containsEntry("fromCache", false);
            } finally {
                releaseDetail.countDown();
            }
            assertThatThrownBy(() -> staleDetail.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(service.cacheSize()).isOne();
            assertThat(service.activeHandles()).isOne();
            var hit = service.read("t", "actorB", negotiated("ws", ".", "tab-3", "prefer"), false);
            assertThat(hit).containsEntry("fromCache", true);
            assertThat(releaseDetailOk.get()).isTrue();
        }
    }

    @Test
    void crossReplicaCredRotationAndRevisionUpdatePreservedWhileWorkerPrivateFlipStillEvicts() throws Exception {
        // 1. Cross-replica cred1 -> cred2 without local preview.revoke()
        var scopeCred1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var scopeCred2 = new PreviewScope("rev-1", GIT_A, "2:hash2");
        currentScope.set(scopeCred1);
        service.read("t", "actorA", negotiated("ws", ".", "tab-1", "prefer"), false);

        var cred1Entered = new CountDownLatch(1);
        var releaseCred1 = new CountDownLatch(1);
        var releaseCred1Ok = new AtomicBoolean();
        doAnswer(call -> {
            WorkspaceSelection sel = call.getArgument(2);
            if (".".equals(sel.cwdRelative())) {
                cred1Entered.countDown();
                releaseCred1Ok.set(releaseCred1.await(5, TimeUnit.SECONDS));
                throw new ManagedAgentException(409, "workspace_file_scope_changed", "Cred rotated");
            }
            return summaryResult(scopeCred2, "repo-1", "owner/repo", "PUBLIC", "Cred2Entry");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> staleCred1 = pool.submit(
                    () -> service.read("t", "actorA", negotiated("ws", ".", "tab-old", "refresh"), false));
            try {
                assertThat(cred1Entered.await(5, TimeUnit.SECONDS)).isTrue();
                currentScope.set(scopeCred2);
                var freshCred2 = service.read(
                        "t", "actorB", negotiated("ws", "packages/sub", "tab-new", "prefer"), false);
                assertThat(freshCred2).containsEntry("fromCache", false);
            } finally {
                releaseCred1.countDown();
            }
            assertThatThrownBy(() -> staleCred1.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(service.cacheSize()).isOne();
            assertThat(service.read("t", "actorB", negotiated("ws", "packages/sub", "tab-hit", "prefer"), false))
                    .containsEntry("fromCache", true);
            assertThat(releaseCred1Ok.get()).isTrue();
        }

        // 2. Single-node rev-1 -> rev-2 metadata update for same actor & same repo-1
        var svcRev = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        var scopeRev1 = new PreviewScope("rev-1", GIT_A, "1:hash1");
        var scopeRev2 = new PreviewScope("rev-2", GIT_A, "1:hash1");
        currentScope.set(scopeRev1);
        doAnswer(call -> summaryResult(currentScope.get(), "repo-1", "owner/repo", "PUBLIC", "Rev1"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        var hRev1 = svcRev.read("t", "actorA", negotiated("ws", ".", "tab-1", "prefer"), false);

        var rev1DetailEntered = new CountDownLatch(1);
        var releaseRev1Detail = new CountDownLatch(1);
        var releaseRev1DetailOk = new AtomicBoolean();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                rev1DetailEntered.countDown();
                releaseRev1DetailOk.set(releaseRev1Detail.await(5, TimeUnit.SECONDS));
                return checksResult(scopeRev2, "repo-1", "owner/repo", "PUBLIC");
            }
            return summaryResult(scopeRev2, "repo-1", "owner/repo", "PUBLIC", "Rev2");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> staleRev1Detail = pool.submit(
                    () -> svcRev.read("t", "actorA", detail("ws", ".", "tab-1", hRev1.get("previewId")), true));
            try {
                assertThat(rev1DetailEntered.await(5, TimeUnit.SECONDS)).isTrue();
                currentScope.set(scopeRev2);
                assertThat(svcRev.read("t", "actorA", negotiated("ws", ".", "tab-2", "refresh"), false))
                        .containsEntry("fromCache", false);
            } finally {
                releaseRev1Detail.countDown();
            }
            assertThatThrownBy(() -> staleRev1Detail.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(svcRev.activeHandles()).isEqualTo(1);
            assertThat(svcRev.cacheSize()).isOne();
            assertThat(svcRev.read("t", "actorA", negotiated("ws", ".", "tab-3", "prefer"), false))
                    .containsEntry("fromCache", true);
            assertThat(releaseRev1DetailOk.get()).isTrue();
        }

        // 3. Real-Worker previewScopeChanged (PRIVATE flip on same repo-1, G1, cred-1) still evicts gen=3 across actors
        var svcFlip = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        var scopeActorA = new PreviewScope("rev-A", GIT_A, "1:hash1");
        var scopeActorB = new PreviewScope("rev-B", GIT_A, "1:hash1");
        doAnswer(call -> summaryResult(
                "actorA".equals(call.getArgument(1)) ? scopeActorA : scopeActorB,
                "repo-1", "owner/repo", "PUBLIC", "OpenPR"))
                .when(executor).preview(any(), any(), any(), any(), any(), any());
        var handleA = svcFlip.read("t", "actorA", negotiated("ws", ".", "tab-a", "prefer"), false);

        var flipEntered = new CountDownLatch(1);
        var releaseFlip = new CountDownLatch(1);
        var releaseFlipOk = new AtomicBoolean();
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                flipEntered.countDown();
                releaseFlipOk.set(releaseFlip.await(5, TimeUnit.SECONDS));
                throw new ManagedAgentException(409, "workspace_file_scope_changed", "Worker previewScopeChanged");
            }
            return summaryResult(scopeActorB, "repo-1", "owner/repo", "PUBLIC", "ConcurrentActorB");
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> flipCheck = pool.submit(
                    () -> svcFlip.read("t", "actorA", detail("ws", ".", "tab-a", handleA.get("previewId")), true));
            try {
                assertThat(flipEntered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThat(svcFlip.read("t", "actorB", negotiated("ws", ".", "tab-b", "prefer"), false))
                        .containsEntry("fromCache", false);
                assertThat(svcFlip.cacheSize()).isEqualTo(2);
            } finally {
                releaseFlip.countDown();
            }
            assertThatThrownBy(() -> flipCheck.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(svcFlip.cacheSize()).isZero();
            assertThat(svcFlip.activeHandles()).isZero();
            assertThat(releaseFlipOk.get()).isTrue();
        }
    }
}
