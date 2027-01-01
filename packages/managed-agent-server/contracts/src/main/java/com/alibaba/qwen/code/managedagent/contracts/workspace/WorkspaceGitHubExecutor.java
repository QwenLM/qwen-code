package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.WorkspaceToken;

import java.util.Map;
import java.util.function.Supplier;

/** Executes read-only GitHub PR operations inside a verified Workspace via the shared Node worker. */
public interface WorkspaceGitHubExecutor {
    record PreviewScope(String revision, String gitIdentity, String credentialGeneration) { }

    final class PreviewScopeChangedException extends ManagedAgentException {
        private static final long serialVersionUID = 1L;
        private final transient PreviewScope scope;
        private final boolean remoteProofRejected;

        public PreviewScopeChangedException(PreviewScope scope, boolean remoteProofRejected) {
            super(409, "workspace_file_scope_changed", "Workspace changed; select the file again.");
            this.scope = scope;
            this.remoteProofRejected = remoteProofRejected;
        }

        public PreviewScope scope() {
            return scope;
        }

        public boolean remoteProofRejected() {
            return remoteProofRejected;
        }
    }

    record PreviewResult(PreviewScope scope, Map<String, Object> github) {
        @Override
        public String toString() {
            return "PreviewResult[redacted]";
        }
    }

    record ListOptions(boolean revalidate, boolean refresh, String ifEntryId) { }

    default boolean supportsListCache() {
        return false;
    }

    default Map<String, Object> list(String tenant, String actor, WorkspaceSelection selection,
            ListOptions options, boolean defaultQuery, int limit, Supplier<WorkspaceToken> credentials,
            Supplier<Map<String, Object>> live) {
        throw LocalWorkspaceFiles.unsupported();
    }

    default void revokeLists(String tenant, String actor, String workspace) { }

    default boolean supportsPreview() {
        return false;
    }

    default PreviewResult preview(String tenant, String actor, WorkspaceSelection selection,
            PreviewScope expected, Map<String, Object> request,
            Supplier<WorkspaceToken> credentials) {
        throw LocalWorkspaceFiles.unsupported();
    }

    default PreviewScope verifyPreviewScope(String tenant, String actor, WorkspaceSelection selection,
            Supplier<WorkspaceToken> credentials) {
        throw LocalWorkspaceFiles.unsupported();
    }

    Map<String, Object> execute(String tenantId, String actorId,
            String sessionId, String workspaceId, String cwdRelative,
            Map<String, Object> githubRequest);
}
