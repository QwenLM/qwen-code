package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScopeChangedException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Scope;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.WorkspaceToken;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class WorkspaceGitHubPreviewSupportTest {
    private static final String GIT_A = "a".repeat(64);

    private final WorkspaceFileStore store = mock(WorkspaceFileStore.class);
    private final WorkspaceStorageGuard guard = mock(WorkspaceStorageGuard.class);
    private final WorkspaceGitHubPreviewSupport support =
            new WorkspaceGitHubPreviewSupport(store, guard, new ObjectMapper());
    private final ContextBinding binding = mock(ContextBinding.class);
    private final Scope scope = new Scope(binding, "LOCAL", "rev-1", null, 1L);
    private final Map<String, String> root = Map.of("root", "/tmp/ws");
    private final WorkspaceSelection selection = new WorkspaceSelection("ws", ".");
    private final AtomicReference<Map<String, Object>> previewContents = new AtomicReference<>();

    @BeforeEach
    void setup() {
        previewContents.set(Map.of(
                "protocolVersion", 1, "kind", "preview", "gitIdentity", GIT_A,
                "repositoryId", "repo-1", "repositoryName", "owner/repo", "visibility", "PUBLIC",
                "rows", List.of(), "hasMore", false));
        when(store.readScope(eq("t"), eq("a"), any(Locator.class), eq(true))).thenReturn(scope);
        when(guard.fileRoot(binding)).thenReturn(root);
        when(store.runGitHubRead(any())).thenAnswer(inv -> inv.getArgument(0, Supplier.class).get());
        when(store.localGitHub(eq(root), eq(binding), isNull(), any(), isNull())).thenAnswer(inv -> {
            Map<?, ?> req = inv.getArgument(3);
            if ("listIdentity".equals(req.get("operation"))) {
                return Map.of("github", Map.of("protocolVersion", 1, "kind", "ok", "key", GIT_A));
            }
            return Map.of("github", previewContents.get());
        });
    }

    private static Supplier<WorkspaceToken> tokens(WorkspaceToken... sequence) {
        var calls = new AtomicInteger();
        return () -> sequence[Math.min(calls.getAndIncrement(), sequence.length - 1)];
    }

    @Test
    void blankTokenOrBlankGenerationFromCredentialStoreRejectedBeforePreviewDispatch() {
        var previewDispatches = new AtomicInteger();
        when(store.localGitHub(eq(root), eq(binding), isNull(), any(), isNull())).thenAnswer(inv -> {
            Map<?, ?> req = inv.getArgument(3);
            if ("listIdentity".equals(req.get("operation"))) {
                return Map.of("github", Map.of("protocolVersion", 1, "kind", "ok", "key", GIT_A));
            }
            previewDispatches.incrementAndGet();
            return Map.of("github", previewContents.get());
        });

        for (var bad : List.of(
                new WorkspaceToken(" ", "gen-1"),
                new WorkspaceToken("", "gen-1"),
                new WorkspaceToken("\t\n", "gen-1"),
                new WorkspaceToken("tok", " "),
                new WorkspaceToken("tok", ""))) {
            assertThatThrownBy(() -> support.verifyPreviewScope("t", "a", selection, () -> bad))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            e -> assertThat(e.getCode()).isEqualTo("workspace_file_scope_changed"));
            assertThatThrownBy(() -> support.preview(
                    "t", "a", selection, null, Map.of("operation", "preview"), () -> bad))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            e -> assertThat(e.getCode()).isEqualTo("workspace_file_scope_changed"));
        }
        assertThat(previewDispatches).hasValue(0);
    }

    @Test
    void verifyPreviewScopeRejectsCredentialChangeBetweenVerifyAndPostVerifyCheck() {
        var tok1 = new WorkspaceToken("tok-1", "gen-1");
        var tok2 = new WorkspaceToken("tok-2", "gen-2");
        assertThatThrownBy(() -> support.verifyPreviewScope("t", "a", selection, tokens(tok1, tok2)))
                .isInstanceOfSatisfying(PreviewScopeChangedException.class, e -> {
                    assertThat(e.remoteProofRejected()).isFalse();
                    assertThat(e.scope().credentialGeneration()).isEqualTo("gen-1");
                });
    }

    @Test
    void previewRejectsCredentialChangeAfterDispatchAsScopeChanged() {
        var tok1 = new WorkspaceToken("tok-1", "gen-1");
        var tok2 = new WorkspaceToken("tok-2", "gen-2");
        var reads = new AtomicInteger();
        when(store.readScope(eq("t"), eq("a"), any(Locator.class), eq(true))).thenAnswer(inv -> {
            reads.incrementAndGet();
            return scope;
        });
        assertThatThrownBy(() -> support.preview(
                "t", "a", selection, null, Map.of("operation", "preview"), tokens(tok1, tok2)))
                .isInstanceOfSatisfying(PreviewScopeChangedException.class, e -> {
                    assertThat(e.remoteProofRejected()).isFalse();
                    assertThat(e.scope().credentialGeneration()).isEqualTo("gen-1");
                });
        assertThat(reads.get()).isEqualTo(2);
    }

    @Test
    void previewWrapsPostDispatchScopeMismatchInTryCatchAsPreviewScopeChanged() {
        var changedScope = new Scope(binding, "LOCAL", "rev-changed", null, 1L);
        var reads = new AtomicInteger();
        when(store.readScope(eq("t"), eq("a"), any(Locator.class), eq(true))).thenAnswer(inv -> {
            int n = reads.incrementAndGet();
            return n <= 2 ? scope : changedScope;
        });
        var tok = new WorkspaceToken("tok", "gen-1");

        assertThatThrownBy(() -> support.preview(
                "t", "a", selection, null, Map.of("operation", "preview"), () -> tok))
                .isInstanceOfSatisfying(PreviewScopeChangedException.class, e -> {
                    assertThat(e.remoteProofRejected()).isFalse();
                    assertThat(e.scope().credentialGeneration()).isEqualTo("gen-1");
                });
        assertThat(reads.get()).isEqualTo(3);
    }

    @Test
    void previewReturnsResultWhenCredentialAndScopeStayStableAcrossPostChecks() {
        var tok = new WorkspaceToken("tok", "gen-1");
        PreviewResult result = support.preview(
                "t", "a", selection, null, Map.of("operation", "preview"), () -> tok);
        assertThat(result.scope().credentialGeneration()).isEqualTo("gen-1");
        assertThat(result.github()).doesNotContainKey("gitIdentity").containsEntry("repositoryId", "repo-1");
    }

    @Test
    void previewRejectsCredentialChangeDuringFinalScopeVerification() {
        var tok1 = new WorkspaceToken("tok-1", "gen-1");
        var tok2 = new WorkspaceToken("tok-2", "gen-2");
        assertThatThrownBy(() -> support.preview(
                "t", "a", selection, null, Map.of("operation", "preview"), tokens(tok1, tok1, tok2)))
                .isInstanceOfSatisfying(PreviewScopeChangedException.class, e -> {
                    assertThat(e.remoteProofRejected()).isFalse();
                    assertThat(e.scope().credentialGeneration()).isEqualTo("gen-1");
                });
    }
}
