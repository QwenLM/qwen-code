/*
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ManagedGitHubPrPreviewIsolationTest {
    private static final String SHA = "a".repeat(40);
    private final WorkspaceGitHubExecutor executor = mock(WorkspaceGitHubExecutor.class);
    private final WorkspaceGitHubCredentialStore credentials = mock(WorkspaceGitHubCredentialStore.class);
    private final ManagedGitHubPrPreview service = new ManagedGitHubPrPreview(
            true, executor, credentials, () -> 0L);
    private final AtomicInteger calls = new AtomicInteger();
    private volatile boolean failDetail;

    private Map<String, Object> summary() {
        return new java.util.HashMap<>(Map.of("version", 1, "clientId", "tab", "workspaceId", "ws",
                "cwdRelative", "."));
    }

    private Map<String, Object> detailRequest(Object previewId) {
        return Map.of("version", 1, "clientId", "tab", "workspaceId", "ws", "cwdRelative", ".",
                "previewId", previewId, "headSha", SHA, "number", 3);
    }

    @BeforeEach
    void bindCredentials() {
        when(credentials.workspaceToken(any(), any())).thenAnswer(inv -> {
            assertThat((Object) inv.getArgument(0)).isEqualTo("tenant");
            assertThat((Object) inv.getArgument(1)).isEqualTo("ws");
            return null;
        });
    }

    private void checkScopeAndSupplier(org.mockito.invocation.InvocationOnMock call) {
        boolean isDetail = "previewChecks".equals(((Map<?, ?>) call.getArgument(4)).get("operation"));
        if (isDetail) {
            assertThat((PreviewScope) call.getArgument(3)).isEqualTo(new PreviewScope("revision", "git", "generation"));
        } else {
            assertThat((Object) call.getArgument(3)).isNull();
        }
        ((java.util.function.Supplier<?>) call.getArgument(5)).get();
    }

    private void stub() {
        when(executor.supportsPreview()).thenReturn(true);
        when(executor.preview(any(), any(), any(), any(), any(), any())).thenAnswer(call -> {
            checkScopeAndSupplier(call);
            int n = calls.incrementAndGet();
            @SuppressWarnings("unchecked")
            Map<String, Object> sent = call.getArgument(4);
            if ("previewChecks".equals(sent.get("operation"))) {
                if (failDetail) {
                    throw new IllegalStateException("worker timeout");
                }
                return new PreviewResult(new PreviewScope("revision", "git", "generation"),
                        Map.of("protocolVersion", 1, "kind", "previewChecks", "repositoryId", "repo-id",
                                "repositoryName", "owner/repo", "visibility", "PUBLIC", "number", 3,
                                "headSha", SHA, "ci", Map.of("state", "confirmed", "value", "passing")));
            }
            Map<String, Object> row = Map.of("number", 3, "headSha", SHA, "title", "title-" + n,
                    "url", "https://github.com/owner/repo/pull/3", "isDraft", false,
                    "author", "alice", "updatedAt", 1710000000000L, "ci", Map.of("state", "unconfirmed"));
            return new PreviewResult(new PreviewScope("revision", "git", "generation"),
                    Map.of("protocolVersion", 1, "kind", "preview", "repositoryId", "repo-id",
                            "repositoryName", "owner/repo", "visibility", "PUBLIC",
                            "rows", List.of(row), "hasMore", false));
        });
    }

    @Test
    void failedDetailInvalidatesOnlyItsOwnHandle() {
        stub();
        var first = service.read("tenant", "actor", summary(), false);
        var second = service.read("tenant", "actor", summary(), false);
        failDetail = true;
        assertThatThrownBy(() -> service.read("tenant", "actor", detailRequest(second.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
        failDetail = false;
        assertThat(service.read("tenant", "actor", detailRequest(first.get("previewId")), true))
                .containsEntry("kind", "previewChecks");
    }

    @Test
    void failedDetailInvalidatesItsOwnHandle() {
        stub();
        var first = service.read("tenant", "actor", summary(), false);
        failDetail = true;
        assertThatThrownBy(() -> service.read("tenant", "actor", detailRequest(first.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
        failDetail = false;
        int afterFailure = calls.get();
        assertThatThrownBy(() -> service.read("tenant", "actor", detailRequest(first.get("previewId")), true))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(calls.get()).isEqualTo(afterFailure);
    }

    @Test
    void failingNewerSummaryKeepsOlderInFlightSummary() throws Exception {
        when(executor.supportsPreview()).thenReturn(true);
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var detailCalled = new AtomicInteger();
        when(executor.preview(any(), any(), any(), any(), any(), any())).thenAnswer(call -> {
            checkScopeAndSupplier(call);
            int n = calls.incrementAndGet();
            if (n == 1) {
                entered.countDown();
                if (!release.await(5, TimeUnit.SECONDS)) {
                    throw new AssertionError("summary timed out waiting for release");
                }
            } else {
                throw new IllegalStateException("newer summary failed");
            }
            Map<String, Object> row = Map.of("number", 3, "headSha", SHA, "title", "title",
                    "url", "https://github.com/owner/repo/pull/3", "isDraft", false,
                    "author", "alice", "updatedAt", 1710000000000L, "ci", Map.of("state", "unconfirmed"));
            return new PreviewResult(new PreviewScope("revision", "git", "generation"),
                    Map.of("protocolVersion", 1, "kind", "preview", "repositoryId", "repo-id",
                            "repositoryName", "owner/repo", "visibility", "PUBLIC",
                            "rows", List.of(row), "hasMore", false));
        });
        detailCalled.get();
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var older = pool.submit(() -> service.read("tenant", "actor", summary(), false));
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            assertThatThrownBy(() -> service.read("tenant", "actor", summary(), false))
                    .isInstanceOf(ManagedAgentException.class);
            release.countDown();
            assertThat(older.get(5, TimeUnit.SECONDS)).containsEntry("kind", "preview");
        }
    }
}
