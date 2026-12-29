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
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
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
}
