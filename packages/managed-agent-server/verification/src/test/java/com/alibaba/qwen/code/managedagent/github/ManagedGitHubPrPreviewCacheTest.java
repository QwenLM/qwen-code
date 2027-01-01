package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.api.ManagedGitHubPrController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedGitHubPrConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionPrStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.Source;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.WorkspaceToken;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.LongSupplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedGitHubPrPreviewCacheTest {
    private static final String SHA = "a".repeat(40);
    private static final String GIT_A = "1".repeat(64);
    private static final String GIT_B = "2".repeat(64);

    private final WorkspaceGitHubExecutor executor = mock(WorkspaceGitHubExecutor.class);
    private final WorkspaceGitHubCredentialStore credentials = mock(WorkspaceGitHubCredentialStore.class);
    private final AtomicLong clock = new AtomicLong();
    private final AtomicInteger remoteSummaryCalls = new AtomicInteger();
    private final AtomicInteger remoteChecksCalls = new AtomicInteger();
    private final AtomicInteger localVerifyCalls = new AtomicInteger();
    private final AtomicReference<PreviewScope> currentScope = new AtomicReference<>(
            new PreviewScope("rev-1", GIT_A, "1:hash1"));
    private final AtomicReference<String> visibility = new AtomicReference<>("PUBLIC");
    private final AtomicReference<String> repositoryId = new AtomicReference<>("repo-id-1");
    private final AtomicReference<String> repositoryName = new AtomicReference<>("owner/repo");
    private final AtomicReference<String> checkVerdict = new AtomicReference<>("passing");
    private final AtomicReference<String> titlePrefix = new AtomicReference<>("Fix");
    private ManagedGitHubPrPreview service;

    @BeforeEach
    void setup() {
        when(executor.supportsPreview()).thenReturn(true);
        service = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        when(executor.verifyPreviewScope(any(), any(), any(), any())).thenAnswer(call -> {
            localVerifyCalls.incrementAndGet();
            return currentScope.get();
        });
        when(executor.preview(any(), any(), any(), any(), any(), any())).thenAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            String op = String.valueOf(req.get("operation"));
            if ("previewChecks".equals(op)) {
                remoteChecksCalls.incrementAndGet();
                return new PreviewResult(currentScope.get(), Map.of(
                        "protocolVersion", 1,
                        "kind", "previewChecks",
                        "repositoryId", repositoryId.get(),
                        "repositoryName", repositoryName.get(),
                        "visibility", visibility.get(),
                        "number", 3,
                        "headSha", SHA,
                        "ci", Map.of("state", "confirmed", "value", checkVerdict.get())));
            }
            int seq = remoteSummaryCalls.incrementAndGet();
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("number", 3);
            row.put("headSha", SHA);
            row.put("title", titlePrefix.get() + "-" + seq);
            row.put("url", "https://github.com/" + repositoryName.get() + "/pull/3");
            row.put("author", "alice");
            row.put("isDraft", false);
            row.put("updatedAt", 1710000000000L);
            row.put("ci", Map.of("state", "unconfirmed"));
            return new PreviewResult(currentScope.get(), Map.of(
                    "protocolVersion", 1,
                    "kind", "preview",
                    "repositoryId", repositoryId.get(),
                    "repositoryName", repositoryName.get(),
                    "visibility", visibility.get(),
                    "rows", List.of(row),
                    "hasMore", false));
        });
    }

    private static Map<String, Object> legacySummary(String workspaceId, String clientId) {
        return Map.of("version", 1, "workspaceId", workspaceId, "cwdRelative", ".", "clientId", clientId);
    }

    private static Map<String, Object> negotiatedSummary(String workspaceId, String clientId, String mode) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("version", 1);
        body.put("workspaceId", workspaceId);
        body.put("cwdRelative", ".");
        body.put("clientId", clientId);
        body.put("summaryCacheMode", mode);
        return body;
    }

    private static Map<String, Object> detailReq(String workspaceId, String clientId, Object previewId) {
        return Map.of("version", 1, "workspaceId", workspaceId, "cwdRelative", ".", "clientId", clientId,
                "previewId", previewId, "number", 3, "headSha", SHA);
    }

    @Test
    void flagIndependenceMatrixAndApprovalGate() {
        var config = new ManagedGitHubPrConfiguration();
        @SuppressWarnings("unchecked")
        ObjectProvider<WorkspaceGitHubExecutor> provider = mock(ObjectProvider.class);
        when(provider.getIfAvailable()).thenReturn(executor);
        when(executor.supportsListCache()).thenReturn(true);
        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedSessionStore> sessionStoreProvider = mock(ObjectProvider.class);
        var sessions = mock(ManagedAgentService.class);
        var workspaces = mock(ManagedWorkspaceRegistry.class);
        var prStore = mock(ManagedSessionPrStore.class);
        var properties = new ManagedAgentProperties();
        var mapper = new ObjectMapper();

        for (boolean listCache : new boolean[] {false, true}) {
            for (boolean previewCache : new boolean[] {false, true}) {
                for (boolean approved : new boolean[] {false, true}) {
                    var candidate = config.managedGitHubPrPreview(credentials, provider, true, previewCache, approved);
                    var prService = config.managedGitHubPrService(sessions, workspaces, prStore, credentials,
                            provider, sessionStoreProvider, properties, listCache, mapper);
                    boolean expected = previewCache && approved;
                    assertThat(candidate.available()).isTrue();
                    assertThat(candidate.previewCacheAvailable())
                            .as("listCache=%s previewCache=%s approved=%s", listCache, previewCache, approved)
                            .isEqualTo(expected);
                    assertThat(prService.listCacheAvailable())
                            .as("listCache=%s previewCache=%s approved=%s", listCache, previewCache, approved)
                            .isEqualTo(listCache);
                    if (!expected) {
                        var legacy = candidate.read("t", "a", legacySummary("ws", "tab"), false);
                        assertThat(legacy).doesNotContainKeys("fromCache", "cachedAt");
                        assertThat(candidate.cacheSize()).isZero();
                        assertThat(candidate.epochBucketCount()).isZero();
                        assertThatThrownBy(() -> candidate.read("t", "a", negotiatedSummary("ws", "tab", "prefer"), false))
                                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                                    assertThat(e.getStatus()).isEqualTo(400);
                                    assertThat(e.getCode()).isEqualTo("invalid_request");
                                });
                    } else {
                        var cold = candidate.read("t", "a", negotiatedSummary("ws", "tab", "prefer"), false);
                        assertThat(cold).containsEntry("fromCache", false);
                        assertThat(candidate.cacheSize()).isOne();
                    }
                }
            }
        }
        var previewOff = config.managedGitHubPrPreview(credentials, provider, false, true, true);
        assertThat(previewOff.available()).isFalse();
        assertThat(previewOff.previewCacheAvailable()).isFalse();
        assertThatThrownBy(() -> previewOff.read("t", "a", negotiatedSummary("ws", "tab", "prefer"), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(400);
                    assertThat(e.getCode()).isEqualTo("invalid_request");
                });
        verify(executor, never()).list(any(), any(), any(), any(), any(Boolean.class), any(Integer.class), any(), any());
        verify(executor, never()).revokeLists(any(), any(), any());
    }

    @Test
    void rejectsUnknownExtraKeysOnLegacyNegotiatedAndDetailRequests() {
        var cold = service.read("t", "a", negotiatedSummary("ws", "tab", "prefer"), false);
        for (var invalid : List.of(
                Map.<String, Object>of("version", 1, "clientId", "tab", "workspaceId", "ws",
                        "cwdRelative", ".", "extra", true),
                Map.<String, Object>of("version", 1, "clientId", "tab", "workspaceId", "ws",
                        "extra", true),
                Map.<String, Object>of("version", 1, "clientId", "tab", "workspaceId", "ws",
                        "cwdRelative", ".", "summaryCacheMode", "prefer", "extra", true),
                Map.<String, Object>of("version", 1, "clientId", "tab", "workspaceId", "ws",
                        "cwdRelative", ".", "previewId", String.valueOf(cold.get("previewId")),
                        "number", 3, "headSha", SHA, "summaryCacheMode", "prefer"))) {
            boolean detail = invalid.containsKey("previewId");
            assertThatThrownBy(() -> service.read("t", "a", invalid, detail))
                    .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                        assertThat(e.getStatus()).isEqualTo(400);
                        assertThat(e.getCode()).isEqualTo("invalid_request");
                    });
        }
    }

    @Test
    void fixedSixtySecondWindowAndObservedAtPreservedAcrossHits() {
        doAnswer(call -> {
            remoteSummaryCalls.incrementAndGet();
            clock.addAndGet(TimeUnit.SECONDS.toNanos(5));
            return new PreviewResult(currentScope.get(), Map.of(
                    "protocolVersion", 1, "kind", "preview", "repositoryId", "repo-id-1",
                    "repositoryName", "owner/repo", "visibility", "PUBLIC",
                    "rows", List.of(Map.of("number", 3, "headSha", SHA, "title", "Cold",
                            "url", "https://github.com/owner/repo/pull/3", "author", "alice",
                            "isDraft", false, "updatedAt", 1710000000000L, "ci", Map.of("state", "unconfirmed"))),
                    "hasMore", false));
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        var cold = service.read("t", "a", negotiatedSummary("ws", "tab-1", "prefer"), false);
        assertThat(cold).containsEntry("fromCache", false)
                .doesNotContainKey("cachedAt")
                .containsEntry("remainingMs", 55000L);
        assertThat(remoteSummaryCalls).hasValue(1);
        assertThat(localVerifyCalls).hasValue(0);

        clock.set(TimeUnit.SECONDS.toNanos(59));
        var hit = service.read("t", "a", negotiatedSummary("ws", "tab-2", "prefer"), false);
        assertThat(hit).containsEntry("fromCache", true)
                .containsEntry("observedAt", cold.get("observedAt"))
                .containsEntry("remainingMs", 1000L)
                .containsKey("cachedAt");
        assertThat(hit.get("previewId")).isNotEqualTo(cold.get("previewId"));
        assertThat((Long) hit.get("cachedAt")).isPositive();
        clock.set(TimeUnit.SECONDS.toNanos(59) + 1000);
        var hitAgain = service.read("t", "a", negotiatedSummary("ws", "tab-2b", "prefer"), false);
        assertThat(hitAgain).containsEntry("fromCache", true)
                .containsEntry("observedAt", cold.get("observedAt"))
                .containsEntry("cachedAt", hit.get("cachedAt"));
        assertThat(remoteSummaryCalls).hasValue(1);
        assertThat(localVerifyCalls).hasValue(4);

        clock.set(TimeUnit.SECONDS.toNanos(60));
        var afterExpiry = service.read("t", "a", negotiatedSummary("ws", "tab-3", "prefer"), false);
        assertThat(afterExpiry).containsEntry("fromCache", false)
                .doesNotContainKey("cachedAt")
                .containsEntry("remainingMs", 55000L);
        assertThat(remoteSummaryCalls).hasValue(2);
        var hitAfterRefresh = service.read("t", "a", negotiatedSummary("ws", "tab-4", "prefer"), false);
        assertThat(hitAfterRefresh).containsEntry("fromCache", true)
                .containsEntry("observedAt", afterExpiry.get("observedAt"));
    }

    @Test
    void hitCrossingSixtySecondBoundaryDuringPostProbeFailsWithoutRemoteRetry() {
        service.read("t", "a", negotiatedSummary("ws", "tab-1", "prefer"), false);
        assertThat(remoteSummaryCalls).hasValue(1);
        int handlesBefore = service.activeHandles();

        clock.set(TimeUnit.SECONDS.toNanos(59));
        AtomicInteger probeCount = new AtomicInteger();
        doAnswer(call -> {
            if (probeCount.incrementAndGet() == 2) {
                clock.set(TimeUnit.SECONDS.toNanos(60));
            }
            return currentScope.get();
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        assertThatThrownBy(() -> service.read("t", "a", negotiatedSummary("ws", "tab-2", "prefer"), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(409);
                    assertThat(e.getCode()).isEqualTo("github_preview_unavailable");
                });
        assertThat(remoteSummaryCalls).hasValue(1);
        assertThat(service.activeHandles()).isEqualTo(handlesBefore);
        assertThat(service.cacheSize()).isZero();
    }

    @Test
    void preferHitRejectsWhenSecondLocalProbeChangesRevisionWithSameCredential() {
        var cold = service.read("t", "a", negotiatedSummary("ws", "tab-1", "prefer"), false);
        assertThat(cold).containsEntry("fromCache", false);
        assertThat(service.cacheSize()).isOne();
        assertThat(service.activeHandles()).isOne();
        PreviewScope cachedScope = currentScope.get();

        var probes = new AtomicInteger();
        doAnswer(call -> {
            int n = probes.incrementAndGet();
            if (n == 2) {
                return new PreviewScope("rev-2", cachedScope.gitIdentity(), cachedScope.credentialGeneration());
            }
            return cachedScope;
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        assertThatThrownBy(() -> service.read("t", "a", negotiatedSummary("ws", "tab-2", "prefer"), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(409);
                    assertThat(e.getCode()).isEqualTo("github_preview_unavailable");
                });
        assertThat(probes.get()).isEqualTo(2);
        assertThat(remoteSummaryCalls).hasValue(1);
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();
    }

    @Test
    void previewChecksWorksOnHitHandleAndNeverMutatesSummaryCache() {
        service.read("t", "a", negotiatedSummary("ws", "tab-1", "prefer"), false);
        int bytesBefore = service.cacheBytes();
        var hit = service.read("t", "a", negotiatedSummary("ws", "tab-2", "prefer"), false);
        assertThat(hit).containsEntry("fromCache", true);

        checkVerdict.set("passing");
        var check1 = service.read("t", "a", detailReq("ws", "tab-2", hit.get("previewId")), true);
        assertThat(check1).containsEntry("kind", "previewChecks")
                .containsEntry("ci", Map.of("state", "confirmed", "value", "passing"));

        checkVerdict.set("failing");
        var check2 = service.read("t", "a", detailReq("ws", "tab-2", hit.get("previewId")), true);
        assertThat(check2).containsEntry("ci", Map.of("state", "confirmed", "value", "failing"));
        assertThat(remoteChecksCalls).hasValue(2);
        assertThat(service.cacheBytes()).isEqualTo(bytesBefore);

        var reopened = service.read("t", "a", negotiatedSummary("ws", "tab-3", "prefer"), false);
        assertThat(reopened).containsEntry("fromCache", true);
        @SuppressWarnings("unchecked")
        var rows = (List<Map<String, Object>>) reopened.get("rows");
        assertThat(rows.getFirst().get("ci")).isEqualTo(Map.of("state", "unconfirmed"));
        assertThat(remoteSummaryCalls).hasValue(1);
    }

    @Test
    void legacyInteroperabilityAndStrictProtocolValidation() {
        var legacy1 = service.read("t", "a", legacySummary("ws", "tab"), false);
        assertThat(legacy1).containsOnlyKeys("kind", "version", "previewId", "remainingMs", "observedAt", "hasMore", "rows");
        assertThat(service.cacheSize()).isZero();

        service.read("t", "a", negotiatedSummary("ws", "tab", "prefer"), false);
        assertThat(service.cacheSize()).isOne();

        var legacy2 = service.read("t", "a", legacySummary("ws", "tab"), false);
        assertThat(legacy2).doesNotContainKeys("fromCache", "cachedAt");
        assertThat(remoteSummaryCalls).hasValue(3);
        assertThat(localVerifyCalls).hasValue(0);

        var refreshed = service.read("t", "a", negotiatedSummary("ws", "tab-2", "refresh"), false);
        assertThat(refreshed).containsEntry("fromCache", false).doesNotContainKey("cachedAt");
        assertThat(remoteSummaryCalls).hasValue(4);
        assertThat(service.read("t", "a", detailReq("ws", "tab", legacy1.get("previewId")), true))
                .containsEntry("kind", "previewChecks");

        Map<String, Object> detailWithCache = new HashMap<>(detailReq("ws", "tab", legacy1.get("previewId")));
        detailWithCache.put("summaryCacheMode", "prefer");
        assertThatThrownBy(() -> service.read("t", "a", detailWithCache, true))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(400));

        for (Object invalidMode : new Object[] {"revalidate", "bypass", "", 1}) {
            Map<String, Object> bad = new HashMap<>(legacySummary("ws", "tab"));
            bad.put("summaryCacheMode", invalidMode);
            assertThatThrownBy(() -> service.read("t", "a", bad, false))
                    .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(400));
        }
        Map<String, Object> nullMode = new HashMap<>(legacySummary("ws", "tab"));
        nullMode.put("summaryCacheMode", null);
        assertThatThrownBy(() -> service.read("t", "a", nullMode, false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(400));

        assertThatThrownBy(() -> service.read("t", "a", legacySummary("w".repeat(129), "tab"), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(400));
        assertThatThrownBy(() -> service.read("t", "a",
                Map.of("version", 1, "workspaceId", "ws", "cwdRelative", "a".repeat(1025), "clientId", "tab"), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(400));

        when(executor.supportsPreview()).thenReturn(false);
        assertThatThrownBy(() -> service.read("t", "a", negotiatedSummary("ws", "tab", "prefer"), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(400);
                    assertThat(e.getCode()).isEqualTo("invalid_request");
                });
        when(executor.supportsPreview()).thenReturn(true);
    }

    @Test
    void revocationEpochFencesTwoConcurrentLateColdFills() throws Exception {
        var entered = new CountDownLatch(2);
        var release = new CountDownLatch(1);
        var releaseOk = new AtomicBoolean();
        doAnswer(call -> {
            entered.countDown();
            releaseOk.set(release.await(5, TimeUnit.SECONDS));
            return new PreviewResult(currentScope.get(), Map.of(
                    "protocolVersion", 1, "kind", "preview", "repositoryId", "repo-id-1",
                    "repositoryName", "owner/repo", "visibility", "PUBLIC",
                    "rows", List.of(), "hasMore", false));
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<?> first = pool.submit(() -> service.read("t", "a", negotiatedSummary("ws", "tab-1", "prefer"), false));
            Future<?> second = pool.submit(() -> service.read("t", "a", negotiatedSummary("ws", "tab-2", "prefer"), false));
            try {
                assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                service.revoke("t", "a", "ws");
            } finally {
                release.countDown();
            }
            assertThatThrownBy(() -> first.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThatThrownBy(() -> second.get(5, TimeUnit.SECONDS))
                    .isInstanceOfSatisfying(ExecutionException.class, e -> assertThat(e.getCause())
                            .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("github_preview_unavailable");
                            }));
            assertThat(releaseOk.get()).isTrue();
        }
        assertThat(service.cacheSize()).isZero();
        assertThat(service.activeHandles()).isZero();
    }

    @Test
    void outOfOrderColdFillsNeverOverwriteNewerSnapshot() throws Exception {
        var firstEntered = new CountDownLatch(1);
        var releaseFirst = new CountDownLatch(1);
        var calls = new AtomicInteger();
        var releaseFirstOk = new AtomicBoolean();
        doAnswer(call -> {
            int n = calls.incrementAndGet();
            if (n == 1) {
                firstEntered.countDown();
                releaseFirstOk.set(releaseFirst.await(5, TimeUnit.SECONDS));
            }
            return new PreviewResult(currentScope.get(), Map.of(
                    "protocolVersion", 1, "kind", "preview", "repositoryId", "repo-id-1",
                    "repositoryName", "owner/repo", "visibility", "PUBLIC",
                    "rows", List.of(Map.of("number", 3, "headSha", SHA, "title", "fill-" + n,
                            "url", "https://github.com/owner/repo/pull/3", "author", "alice",
                            "isDraft", false, "updatedAt", 1710000000000L, "ci", Map.of("state", "unconfirmed"))),
                    "hasMore", false));
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> older = pool.submit(
                    () -> service.read("t", "a", negotiatedSummary("ws", "tab-1", "prefer"), false));
            try {
                assertThat(firstEntered.await(5, TimeUnit.SECONDS)).isTrue();
                var newer = service.read("t", "a", negotiatedSummary("ws", "tab-2", "refresh"), false);
                assertThat(newer).containsEntry("fromCache", false);
            } finally {
                releaseFirst.countDown();
            }
            older.get(5, TimeUnit.SECONDS);
            assertThat(releaseFirstOk.get()).isTrue();
        }

        var hit = service.read("t", "a", negotiatedSummary("ws", "tab-3", "prefer"), false);
        assertThat(hit).containsEntry("fromCache", true);
        @SuppressWarnings("unchecked")
        var rows = (List<Map<String, Object>>) hit.get("rows");
        assertThat(rows.getFirst().get("title")).isEqualTo("fill-2");
    }

    @Test
    void busyPreservesCacheAndHandlesWhileVisibilityFlipAndCredentialChangeRevokeFineGrained() {
        var ws1Open = service.read("t", "a", negotiatedSummary("ws-1", "tab-1", "prefer"), false);
        service.read("t", "a", negotiatedSummary("ws-2", "tab-1", "prefer"), false);
        assertThat(service.cacheSize()).isEqualTo(2);

        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("preview".equals(req.get("operation"))) {
                throw new ManagedAgentException(503, "workspace_files_busy", "Busy");
            }
            return new PreviewResult(currentScope.get(), Map.of(
                    "protocolVersion", 1, "kind", "previewChecks", "repositoryId", "repo-id-1",
                    "repositoryName", "owner/repo", "visibility", visibility.get(),
                    "number", 3, "headSha", SHA, "ci", Map.of("state", "confirmed", "value", "passing")));
        }).when(executor).preview(any(), any(), any(), any(), any(), any());
        assertThatThrownBy(() -> service.read("t", "a", negotiatedSummary("ws-1", "tab-2", "refresh"), false))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(service.cacheSize()).isEqualTo(2);
        assertThat(service.read("t", "a", negotiatedSummary("ws-1", "tab-2", "prefer"), false))
                .containsEntry("fromCache", true);

        visibility.set("PRIVATE");
        assertThatThrownBy(() -> service.read("t", "a", detailReq("ws-1", "tab-1", ws1Open.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(service.cacheSize()).isOne();
        assertThat(service.read("t", "a", negotiatedSummary("ws-2", "tab-2", "prefer"), false))
                .containsEntry("fromCache", true);

        visibility.set("PUBLIC");
        doAnswer(call -> {
            @SuppressWarnings("unchecked")
            Map<String, Object> req = call.getArgument(4);
            if ("previewChecks".equals(req.get("operation"))) {
                return new PreviewResult(currentScope.get(), Map.of(
                        "protocolVersion", 1, "kind", "previewChecks", "repositoryId", "repo-id-1",
                        "repositoryName", "owner/repo", "visibility", "PUBLIC",
                        "number", 3, "headSha", SHA, "ci", Map.of("state", "confirmed", "value", "passing")));
            }
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("number", 3);
            row.put("headSha", SHA);
            row.put("title", "Ws1");
            row.put("url", "https://github.com/owner/repo/pull/3");
            row.put("author", "alice");
            row.put("isDraft", false);
            row.put("updatedAt", 1710000000000L);
            row.put("ci", Map.of("state", "unconfirmed"));
            return new PreviewResult(currentScope.get(), Map.of(
                    "protocolVersion", 1, "kind", "preview", "repositoryId", "repo-id-1",
                    "repositoryName", "owner/repo", "visibility", "PUBLIC",
                    "rows", List.of(row), "hasMore", false));
        }).when(executor).preview(any(), any(), any(), any(), any(), any());
        var credService = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        var ws1Handle = credService.read("t", "a", negotiatedSummary("ws-1", "tab-1", "prefer"), false);
        credService.read("t", "a", negotiatedSummary("ws-2", "tab-1", "prefer"), false);
        assertThat(credService.cacheSize()).isEqualTo(2);
        assertThat(credService.activeHandles()).isEqualTo(2);

        var credPrService = mock(ManagedGitHubPrService.class);
        when(credPrService.setWorkspaceCredential("t", "op", "ws-2", "tok", null, false))
                .thenReturn(new ManagedGitHubPrService.CredentialStatusResponse(
                        "ws-2", true, Source.WORKSPACE.wireName(), null, false));
        var controller = new ManagedGitHubPrController(credPrService, credService);
        controller.setCredential(new TenantContext("t", "op"),
                new ManagedGitHubPrController.SetCredentialRequest("ws-2", "tok", null, false));
        assertThat(credService.cacheSize()).isEqualTo(1);
        assertThat(credService.activeHandles()).isEqualTo(1);
        assertThat(credService.read("t", "a", negotiatedSummary("ws-1", "tab-2", "prefer"), false))
                .containsEntry("fromCache", true);
        assertThat(credService.read("t", "a", detailReq("ws-1", "tab-1", ws1Handle.get("previewId")), true))
                .containsEntry("kind", "previewChecks");
    }

    @Test
    void lruEvictsLeastRecentlyUsedVictimAndHitRefreshesRecency() {
        var lruCache = new ManagedGitHubPrPreviewCache(2, 16 * 1024 * 1024, 2 * 1024 * 1024);
        var lruService = new ManagedGitHubPrPreview(true, true, executor, credentials, clock::get, lruCache);
        lruService.read("t", "a", negotiatedSummary("ws-1", "tab", "prefer"), false);
        lruService.read("t", "a", negotiatedSummary("ws-2", "tab", "prefer"), false);
        assertThat(lruService.cacheSize()).isEqualTo(2);

        var hit = lruService.read("t", "a", negotiatedSummary("ws-1", "tab-hit", "prefer"), false);
        assertThat(hit).containsEntry("fromCache", true);
        lruService.read("t", "a", negotiatedSummary("ws-3", "tab", "prefer"), false);
        assertThat(lruService.cacheSize()).isEqualTo(2);
        assertThat(lruCache.hasFreshCandidate("t", "a", "ws-1", ".", clock.get())).isTrue();
        assertThat(lruCache.hasFreshCandidate("t", "a", "ws-3", ".", clock.get())).isTrue();
        assertThat(lruCache.hasFreshCandidate("t", "a", "ws-2", ".", clock.get())).isFalse();
    }

    @Test
    void preferHitDeadlineIsBoundedAtThirtySecondsEvenWhenEntryTtlIsSixtySeconds() {
        service.read("t", "a", negotiatedSummary("ws", "tab-1", "prefer"), false);
        assertThat(remoteSummaryCalls).hasValue(1);
        assertThat(service.activeHandles()).isOne();

        clock.set(TimeUnit.SECONDS.toNanos(10));
        var probes = new AtomicInteger();
        doAnswer(call -> {
            if (probes.incrementAndGet() == 2) {
                clock.set(TimeUnit.SECONDS.toNanos(45));
            }
            return currentScope.get();
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        assertThatThrownBy(() -> service.read("t", "a", negotiatedSummary("ws", "tab-2", "prefer"), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(409);
                    assertThat(e.getCode()).isEqualTo("github_preview_unavailable");
                });
        assertThat(remoteSummaryCalls).hasValue(1);
        assertThat(service.activeHandles()).isOne();
        assertThat(service.cacheSize()).isOne();
    }

    @Test
    void runBoundedExpiresBeforeDispatchWithoutInvokingWorkerWhenFakeClockPassesDeadline() {
        var calls = new AtomicInteger();
        LongSupplier supplier = () -> {
            int n = calls.incrementAndGet();
            return n <= 2 ? 0L : TimeUnit.SECONDS.toNanos(31);
        };
        var boundedService = new ManagedGitHubPrPreview(
                true, true, true, executor, credentials, supplier);
        assertThatThrownBy(() -> boundedService.read(
                "t", "a", negotiatedSummary("ws", "tab", "prefer"), false))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(409);
                    assertThat(e.getCode()).isEqualTo("github_preview_unavailable");
                });
        assertThat(remoteSummaryCalls).hasValue(0);
        assertThat(boundedService.activeHandles()).isZero();
    }

    @Test
    void previewDispatchDoesNotHoldHandleOrCacheMonitorsWhileWorkerBlocked() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var releaseOk = new AtomicBoolean();
        doAnswer(call -> {
            entered.countDown();
            releaseOk.set(release.await(5, TimeUnit.SECONDS));
            return new PreviewResult(currentScope.get(), summaryGithub());
        }).when(executor).preview(any(), any(), any(), any(), any(), any());

        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var future = pool.submit(() -> service.read(
                    "t", "a", negotiatedSummary("ws", "tab", "prefer"), false));
            try {
                assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                assertThat(CompletableFuture.supplyAsync(service::activeHandles).get(2, TimeUnit.SECONDS))
                        .isEqualTo(0);
                assertThat(CompletableFuture.supplyAsync(service::cacheSize).get(2, TimeUnit.SECONDS))
                        .isEqualTo(0);
            } finally {
                release.countDown();
            }
            future.get(5, TimeUnit.SECONDS);
            assertThat(releaseOk.get()).isTrue();
        }
    }

    private Map<String, Object> summaryGithub() {
        return Map.of("protocolVersion", 1, "kind", "preview", "repositoryId", repositoryId.get(),
                "repositoryName", repositoryName.get(), "visibility", "PUBLIC", "rows", List.of(), "hasMore", false);
    }

    @Test
    void repositoryReplacementEvictsOldEntryAndRestartIsolatesState() {
        service.read("t", "a", negotiatedSummary("ws", "tab-1", "prefer"), false);
        assertThat(service.cacheSize()).isOne();

        repositoryId.set("repo-id-2");
        var refreshed = service.read("t", "a", negotiatedSummary("ws", "tab-2", "refresh"), false);
        assertThat(refreshed).containsEntry("fromCache", false);
        assertThat(service.cacheSize()).isOne();

        var hit = service.read("t", "a", negotiatedSummary("ws", "tab-3", "prefer"), false);
        assertThat(hit).containsEntry("fromCache", true);
        assertThat(service.read("t", "a", detailReq("ws", "tab-3", hit.get("previewId")), true))
                .containsEntry("kind", "previewChecks");

        var restarted = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        assertThatThrownBy(() -> restarted.read("t", "a", detailReq("ws", "tab-3", hit.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
        var freshAfterRestart = restarted.read("t", "a", negotiatedSummary("ws", "tab-3", "prefer"), false);
        assertThat(freshAfterRestart).containsEntry("fromCache", false);
    }

    @Test
    void lruCapsOversizeBypassAndHandleCapRace() throws Exception {
        var tinyBudget = new ManagedGitHubPrPreview(true, true, executor, credentials, clock::get,
                new ManagedGitHubPrPreviewCache(128, 1, 1));
        var uncached = tinyBudget.read("t", "a", negotiatedSummary("ws", "tab", "prefer"), false);
        assertThat(uncached).containsEntry("fromCache", false);
        assertThat(tinyBudget.cacheSize()).isZero();

        var lruService = new ManagedGitHubPrPreview(true, true, executor, credentials, clock::get,
                new ManagedGitHubPrPreviewCache(2, 16 * 1024 * 1024, 2 * 1024 * 1024));
        var firstHandle = lruService.read("t", "a", negotiatedSummary("ws-1", "tab", "prefer"), false);
        lruService.read("t", "a", negotiatedSummary("ws-2", "tab", "prefer"), false);
        lruService.read("t", "a", negotiatedSummary("ws-3", "tab", "prefer"), false);
        assertThat(lruService.cacheSize()).isEqualTo(2);
        assertThat(lruService.read("t", "a", detailReq("ws-1", "tab", firstHandle.get("previewId")), true))
                .containsEntry("kind", "previewChecks");

        var oversizeTitle = "x".repeat(2 * 1024 * 1024);
        titlePrefix.set(oversizeTitle);
        var largeLive = service.read("t", "a", negotiatedSummary("ws-huge", "tab", "prefer"), false);
        assertThat(largeLive).containsEntry("fromCache", false);
        assertThat(service.cacheSize()).isZero();
        titlePrefix.set("Fix");

        var byteCapped = new ManagedGitHubPrPreview(true, true, executor, credentials, clock::get,
                new ManagedGitHubPrPreviewCache(128, 2500, 2000));
        titlePrefix.set("y".repeat(600));
        for (int i = 0; i < 6; i++) {
            byteCapped.read("t", "a", negotiatedSummary("ws-" + i, "tab", "prefer"), false);
            assertThat(byteCapped.cacheBytes()).isLessThanOrEqualTo(2500);
        }
        assertThat(byteCapped.cacheSize()).isGreaterThan(0).isLessThan(6);
        titlePrefix.set("Fix");

        var capService = new ManagedGitHubPrPreview(true, true, true, executor, credentials, clock::get);
        capService.read("t", "a", negotiatedSummary("ws-cap", "tab", "prefer"), false);
        for (int i = 1; i < 127; i++) {
            capService.read("t", "a", negotiatedSummary("ws-cap", "tab-" + i, "prefer"), false);
        }
        assertThat(capService.activeHandles()).isEqualTo(127);

        var probeEntered = new CountDownLatch(2);
        var releaseProbes = new CountDownLatch(1);
        AtomicInteger racedProbes = new AtomicInteger();
        var releaseProbesOk = new AtomicBoolean();
        doAnswer(call -> {
            if (racedProbes.incrementAndGet() <= 2) {
                probeEntered.countDown();
                releaseProbesOk.set(releaseProbes.await(5, TimeUnit.SECONDS));
            }
            return currentScope.get();
        }).when(executor).verifyPreviewScope(any(), any(), any(), any());

        int successes = 0;
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Map<String, Object>> r1 = pool.submit(
                    () -> capService.read("t", "a", negotiatedSummary("ws-cap", "race-1", "prefer"), false));
            Future<Map<String, Object>> r2 = pool.submit(
                    () -> capService.read("t", "a", negotiatedSummary("ws-cap", "race-2", "prefer"), false));
            try {
                assertThat(probeEntered.await(5, TimeUnit.SECONDS)).isTrue();
            } finally {
                releaseProbes.countDown();
            }
            for (var future : List.of(r1, r2)) {
                try {
                    future.get(5, TimeUnit.SECONDS);
                    successes++;
                } catch (Exception expected) {
                    assertThat(expected.getCause()).isInstanceOf(ManagedAgentException.class);
                }
            }
            assertThat(releaseProbesOk.get()).isTrue();
        }
        assertThat(successes).isEqualTo(1);
        assertThat(capService.activeHandles()).isEqualTo(128);
        assertThatThrownBy(() -> capService.read("t", "a", negotiatedSummary("ws-cap", "overflow", "prefer"), false))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(capService.activeHandles()).isEqualTo(128);
        clock.set(TimeUnit.SECONDS.toNanos(60));
        assertThat(capService.read("t", "a", negotiatedSummary("ws-cap", "after-expiry", "prefer"), false))
                .containsEntry("fromCache", false);
        assertThat(capService.activeHandles()).isOne();
    }

    @Test
    void realWorkspaceFileStoreHotHitDoesNotAcquireGitHubReadPermits(@TempDir Path temp) throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:pr2d-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceCreationRoot(
                Files.createDirectory(temp.resolve("created")).toRealPath().toString());
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setNodeExecutable("node");
        properties.getRuntimeBroker().setWorkerEntry("/original/cli.js");
        var manager = new DataSourceTransactionManager(source);
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var guard = new WorkspaceStorageGuard(jdbc, manager, properties,
                path -> new StorageIdentityReader.Identity(
                        path.toString(), "test-host", "1", "2", "2026-10-15T00:00:00.123456789Z"));
        var mapper = new ObjectMapper();
        String ws = new WorkspaceCreationStore(jdbc, manager, guard, registry, properties, mapper, Clock.systemUTC())
                .create("tenant", "actor", "Preview2D", "create").workspaceId();
        var files = VerificationFixtures.configure(new WorkspaceFileStore(
                registry, guard, mock(SshWorkspaceService.class), properties, jdbc, manager, mapper));
        try (files) {
            var local = mock(LocalWorkspaceFiles.class);
            files.configureLocalFiles(local);
            when(local.supportsGitHubPreview(anyString(), anyString())).thenReturn(true);

            var remotePermitsHeld = new CountDownLatch(2);
            var releaseRemotePermits = new CountDownLatch(1);
            var identityCalls = new AtomicInteger();
            var remotePreviewCalls = new AtomicInteger();
            var key = new AtomicReference<>(GIT_A);

            var releaseRemotePermitsOk = new AtomicBoolean();
            when(local.readGitHub(anyString(), anyString(), any(), any())).thenAnswer(call -> {
                Map<String, Object> envelope = call.getArgument(2);
                Map<?, ?> github = (Map<?, ?>) envelope.get("github");
                String op = String.valueOf(github.get("operation"));
                if ("listIdentity".equals(op)) {
                    identityCalls.incrementAndGet();
                    return Map.of("github", Map.of("protocolVersion", 1, "kind", "ok", "key", key.get()));
                }
                if ("list".equals(op)) {
                    remotePermitsHeld.countDown();
                    releaseRemotePermitsOk.set(releaseRemotePermits.await(5, TimeUnit.SECONDS));
                    return Map.of("github", Map.of("protocolVersion", 1, "kind", "ok", "pullRequests", List.of()));
                }
                remotePreviewCalls.incrementAndGet();
                return Map.of("github", Map.of(
                        "protocolVersion", 1, "kind", "preview", "gitIdentity", key.get(),
                        "repositoryId", "repo-1", "repositoryName", "owner/repo", "visibility", "PUBLIC",
                        "rows", List.of(), "hasMore", false));
            });

            var credStore = mock(WorkspaceGitHubCredentialStore.class);
            var token = new AtomicReference<>(new WorkspaceToken("tok-1", "1:abc"));
            when(credStore.workspaceToken("tenant", ws)).thenAnswer(inv -> token.get());

            var realPreview = new ManagedGitHubPrPreview(true, true, true, files, credStore, clock::get);
            var cold = realPreview.read("tenant", "actor", negotiatedSummary(ws, "tab-1", "prefer"), false);
            assertThat(cold).containsEntry("fromCache", false);
            assertThat(remotePreviewCalls).hasValue(1);
            int identitiesAfterCold = identityCalls.get();

            try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
                var holder1 = pool.submit(() -> files.execute("tenant", "actor", null, ws, ".",
                        Map.of("protocolVersion", 1, "operation", "list")));
                var holder2 = pool.submit(() -> files.execute("tenant", "actor", null, ws, ".",
                        Map.of("protocolVersion", 1, "operation", "list")));
                try {
                    assertThat(remotePermitsHeld.await(5, TimeUnit.SECONDS)).isTrue();
                    assertThatThrownBy(() -> files.execute("tenant", "actor", null, ws, ".",
                            Map.of("protocolVersion", 1, "operation", "list")))
                            .isInstanceOfSatisfying(ManagedAgentException.class,
                                    e -> assertThat(e.getCode()).isEqualTo("workspace_files_busy"));

                    var hit = realPreview.read("tenant", "actor", negotiatedSummary(ws, "tab-2", "prefer"), false);
                    assertThat(hit).containsEntry("fromCache", true);
                    assertThat(remotePreviewCalls).hasValue(1);
                    assertThat(identityCalls.get() - identitiesAfterCold).isEqualTo(2);

                    token.set(new WorkspaceToken("tok-2", "2:def"));
                    assertThatThrownBy(() -> realPreview.read(
                            "tenant", "actor", negotiatedSummary(ws, "tab-3", "prefer"), false))
                            .isInstanceOf(ManagedAgentException.class);
                    assertThat(realPreview.cacheSize()).isZero();
                } finally {
                    releaseRemotePermits.countDown();
                }
                holder1.get(5, TimeUnit.SECONDS);
                holder2.get(5, TimeUnit.SECONDS);
                assertThat(releaseRemotePermitsOk.get()).isTrue();
            }
            PreviewScope verified = files.verifyPreviewScope(
                    "tenant", "actor", new WorkspaceSelection(ws, "."), token::get);
            assertThat(verified.gitIdentity()).isEqualTo(GIT_A);
            assertThat(verified.credentialGeneration()).isEqualTo("2:def");
            key.set(GIT_B);
            assertThat(files.verifyPreviewScope(
                    "tenant", "actor", new WorkspaceSelection(ws, "."), token::get).gitIdentity()).isEqualTo(GIT_B);
            token.set(null);
            assertThatThrownBy(() -> files.verifyPreviewScope(
                    "tenant", "actor", new WorkspaceSelection(ws, "."), token::get))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            e -> assertThat(e.getCode()).isEqualTo("workspace_file_scope_changed"));
        }
    }

    @Test
    void realH2SharedWorkspaceDistinctActorRevisionsCoexistAndFencedStorageRevokesCache(@TempDir Path temp)
            throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:pr2d-shared-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceCreationRoot(
                Files.createDirectory(temp.resolve("created")).toRealPath().toString());
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setNodeExecutable("node");
        properties.getRuntimeBroker().setWorkerEntry("/original/cli.js");
        var manager = new DataSourceTransactionManager(source);
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var guard = new WorkspaceStorageGuard(jdbc, manager, properties,
                path -> new StorageIdentityReader.Identity(
                        path.toString(), "test-host", "1", "2", "2026-10-15T00:00:00.123456789Z"));
        var mapper = new ObjectMapper();
        String ws = new WorkspaceCreationStore(jdbc, manager, guard, registry, properties, mapper, Clock.systemUTC())
                .create("tenant", "actorA", "Shared2D", "create").workspaceId();
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES ('tenant', ?, 'actorB', 'READER')", ws);
        var files = VerificationFixtures.configure(new WorkspaceFileStore(
                registry, guard, mock(SshWorkspaceService.class), properties, jdbc, manager, mapper));
        try (files) {
            var local = mock(LocalWorkspaceFiles.class);
            files.configureLocalFiles(local);
            when(local.supportsGitHubPreview(anyString(), anyString())).thenReturn(true);
            var remoteCalls = new AtomicInteger();
            when(local.readGitHub(anyString(), anyString(), any(), any())).thenAnswer(call -> {
                Map<String, Object> envelope = call.getArgument(2);
                Map<?, ?> github = (Map<?, ?>) envelope.get("github");
                if ("listIdentity".equals(github.get("operation"))) {
                    return Map.of("github", Map.of("protocolVersion", 1, "kind", "ok", "key", GIT_A));
                }
                remoteCalls.incrementAndGet();
                return Map.of("github", Map.of(
                        "protocolVersion", 1, "kind", "preview", "gitIdentity", GIT_A,
                        "repositoryId", "repo-shared", "repositoryName", "owner/shared", "visibility", "PUBLIC",
                        "rows", List.of(), "hasMore", false));
            });
            var credStore = mock(WorkspaceGitHubCredentialStore.class);
            var token = new WorkspaceToken("tok-shared", "1:shared");
            when(credStore.workspaceToken("tenant", ws)).thenReturn(token);

            PreviewScope scopeA = files.verifyPreviewScope(
                    "tenant", "actorA", new WorkspaceSelection(ws, "."), () -> token);
            PreviewScope scopeB = files.verifyPreviewScope(
                    "tenant", "actorB", new WorkspaceSelection(ws, "."), () -> token);
            assertThat(scopeA.revision()).isNotEqualTo(scopeB.revision());

            var localCache = new ManagedGitHubPrPreviewCache();
            var realPreview = new ManagedGitHubPrPreview(true, true, files, credStore, clock::get, localCache);
            var openObserver = localCache.captureEpoch("tenant", "actorA", ws);
            assertThat(realPreview.read("tenant", "actorA", negotiatedSummary(ws, "tab-a", "prefer"), false))
                    .containsEntry("fromCache", false);
            assertThat(realPreview.read("tenant", "actorB", negotiatedSummary(ws, "tab-b", "prefer"), false))
                    .containsEntry("fromCache", false);
            assertThat(realPreview.cacheSize()).isEqualTo(2);
            assertThat(localCache.epochBucketCount()).isZero();
            localCache.releaseTicket(openObserver);
            assertThat(realPreview.epochBucketCount()).isZero();
            assertThat(remoteCalls).hasValue(2);

            try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
                var hitObserver = localCache.captureEpoch("tenant", "observer", ws);
                Future<Map<String, Object>> hitA = pool.submit(() -> realPreview.read(
                        "tenant", "actorA", negotiatedSummary(ws, "tab-a2", "prefer"), false));
                Future<Map<String, Object>> hitB = pool.submit(() -> realPreview.read(
                        "tenant", "actorB", negotiatedSummary(ws, "tab-b2", "prefer"), false));
                assertThat(hitA.get(5, TimeUnit.SECONDS)).containsEntry("fromCache", true);
                assertThat(hitB.get(5, TimeUnit.SECONDS)).containsEntry("fromCache", true);
                assertThat(localCache.epochBucketCount()).isZero();
                localCache.releaseTicket(hitObserver);
                assertThat(localCache.epochBucketCount()).isZero();
            }
            assertThat(remoteCalls).hasValue(2);
            assertThat(realPreview.cacheSize()).isEqualTo(2);
            assertThat(realPreview.epochBucketCount()).isZero();

            jdbc.update("UPDATE ma_storage SET fence_operation_id = 'migrate-1' WHERE tenant_id = 'tenant'");
            assertThatThrownBy(() -> files.verifyPreviewScope(
                    "tenant", "actorA", new WorkspaceSelection(ws, "."), () -> token))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            e -> assertThat(e.getCode()).isEqualTo("workspace_unavailable"));
            assertThatThrownBy(() -> realPreview.read(
                    "tenant", "actorA", negotiatedSummary(ws, "tab-a3", "prefer"), false))
                    .isInstanceOf(ManagedAgentException.class);
            assertThat(realPreview.cacheSize()).isOne();
        }
    }

    @Test
    void realWorkerPreviewScopeChangedPayloadSetsRemoteProofRejectedAndRevokesSameCredSiblings(
            @TempDir Path temp) throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:pr2d-scope-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceCreationRoot(
                Files.createDirectory(temp.resolve("created")).toRealPath().toString());
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setNodeExecutable("node");
        properties.getRuntimeBroker().setWorkerEntry("/original/cli.js");
        var manager = new DataSourceTransactionManager(source);
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var guard = new WorkspaceStorageGuard(jdbc, manager, properties,
                path -> new StorageIdentityReader.Identity(
                        path.toString(), "test-host", "1", "2", "2026-10-15T00:00:00.123456789Z"));
        var mapper = new ObjectMapper();
        String ws = new WorkspaceCreationStore(jdbc, manager, guard, registry, properties, mapper, Clock.systemUTC())
                .create("tenant", "actor", "PreviewScope2D", "create").workspaceId();
        var files = VerificationFixtures.configure(new WorkspaceFileStore(
                registry, guard, mock(SshWorkspaceService.class), properties, jdbc, manager, mapper));
        try (files) {
            String storageId = jdbc.queryForObject(
                    "SELECT storage_id FROM ma_storage WHERE tenant_id = 'tenant'", String.class);
            Files.createDirectories(guard.createdStorageRoot("tenant", storageId).resolve("packages/b"));
            var local = mock(LocalWorkspaceFiles.class);
            files.configureLocalFiles(local);
            when(local.supportsGitHubPreview(anyString(), anyString())).thenReturn(true);
            var malformed = new AtomicReference<>(false);
            when(local.readGitHub(anyString(), anyString(), any(), any())).thenAnswer(call -> {
                Map<String, Object> envelope = call.getArgument(2);
                Map<?, ?> github = (Map<?, ?>) envelope.get("github");
                if ("listIdentity".equals(github.get("operation"))) {
                    return Map.of("github", Map.of("protocolVersion", 1, "kind", "ok", "key", GIT_A));
                }
                if ("packages/b".equals(envelope.get("cwdRelative"))) {
                    return Map.of("github", Map.of(
                            "protocolVersion", 1, "kind", "preview", "gitIdentity", GIT_A,
                            "repositoryId", "repo-b", "repositoryName", "owner/repo-b",
                            "visibility", "PUBLIC", "rows", List.of(), "hasMore", false));
                }
                if (malformed.get()) {
                    return Map.of("github", Map.of("protocolVersion", 2, "kind", "previewScopeChanged"));
                }
                return Map.of("github", Map.of("protocolVersion", 1, "kind", "previewScopeChanged"));
            });

            var credStore = mock(WorkspaceGitHubCredentialStore.class);
            var token = new WorkspaceToken("tok-1", "1:abc");
            when(credStore.workspaceToken("tenant", ws)).thenReturn(token);
            var realPreview = new ManagedGitHubPrPreview(true, true, true, files, credStore, clock::get);

            Map<String, Object> subPrefer = new LinkedHashMap<>(negotiatedSummary(ws, "tab-b", "prefer"));
            subPrefer.put("cwdRelative", "packages/b");
            var sibling = realPreview.read("tenant", "actor", subPrefer, false);
            assertThat(sibling).containsEntry("fromCache", false);
            assertThat(realPreview.cacheSize()).isOne();
            assertThat(realPreview.activeHandles()).isOne();

            assertThatThrownBy(() -> realPreview.read("tenant", "actor",
                    negotiatedSummary(ws, "tab-a", "refresh"), false))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            e -> assertThat(e.getStatus()).isEqualTo(409));
            assertThat(realPreview.cacheSize()).isZero();
            assertThat(realPreview.activeHandles()).isZero();
            assertThat(realPreview.read("tenant", "actor", subPrefer, false))
                    .containsEntry("fromCache", false);

            malformed.set(true);
            assertThat(realPreview.cacheSize()).isOne();
            assertThat(realPreview.activeHandles()).isOne();
            assertThatThrownBy(() -> realPreview.read("tenant", "actor",
                    negotiatedSummary(ws, "tab-a2", "refresh"), false))
                    .isInstanceOf(ManagedAgentException.class);
            assertThat(realPreview.cacheSize()).isOne();
            assertThat(realPreview.activeHandles()).isOne();
            assertThat(realPreview.read("tenant", "actor", subPrefer, false))
                    .containsEntry("fromCache", true);
        }
    }
}
