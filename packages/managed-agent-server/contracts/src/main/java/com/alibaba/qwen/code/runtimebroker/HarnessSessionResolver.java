package com.alibaba.qwen.code.runtimebroker;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

/**
 * Resolves the authoritative Runtime scope for one Harness Session.
 *
 * <p>The returned scope must remain stable for the lifetime of every Runtime
 * Session created under it. A genuine scope change requires a new Runtime
 * Session identity.
 */
public interface HarnessSessionResolver {
    public record WorkspaceContext(String cwdRelative, String contextRevision, String projectRelative) { }

    public record Capabilities(RuntimeScope scope, WorkspaceContext workspaceContext, boolean grepSupported) {
        public Capabilities(RuntimeScope scope, WorkspaceContext workspaceContext) {
            this(scope, workspaceContext, false);
        }
    }

    public default CompletionStage<Capabilities> resolveCapabilities(String harnessSessionId, RuntimeLifecycleAuthority authority) {
        return resolveAdmission(harnessSessionId, authority).thenApply(scope -> new Capabilities(scope, null));
    }

    public CompletionStage<RuntimeScope> resolve(String harnessSessionId);

    /**
     * Resolves the scope for a route that admits new work (a warm). The
     * default is a plain resolve; an implementation that fences a closed
     * Session does so here, so teardown routes such as release and
     * unknown-outcome reconciliation still resolve that Session's scope.
     */
    public default CompletionStage<RuntimeScope> resolveAdmission(
            String harnessSessionId) {
        return resolve(harnessSessionId);
    }

    /**
     * The authority-carrying admission resolve. A null authority is the same
     * admission resolve, so an implementation that overrides only the one-arg
     * form keeps its fence.
     */
    public default CompletionStage<RuntimeScope> resolveAdmission(
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        if (authority == null) {
            return resolveAdmission(harnessSessionId);
        }
        return resolve(harnessSessionId, authority);
    }

    public default CompletionStage<RuntimeScope> resolve(String harnessSessionId, RuntimeLifecycleAuthority authority) {
        if (authority != null) {
            return CompletableFuture.failedFuture(new RuntimeBrokerException(
                    409, "runtime_lifecycle_unavailable", "Lifecycle authority is unavailable", false));
        }
        return resolve(harnessSessionId);
    }

    public default CompletionStage<String> resolveTenant(String harnessSessionId) {
        return resolve(harnessSessionId).thenApply(RuntimeScope::getTenantId);
    }

    /**
     * Resolves and authorizes a shared external Workspace scope without an
     * owning Harness Session. Only a Workspace-aware control plane can verify
     * ownership, grants and storage registration, so the default refuses.
     */
    public default CompletionStage<RuntimeScope> resolveExternalWorkspaceAdmission(
            String tenantId, String workspaceId, long workspaceGeneration, String actorId) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(
                409, "workspace_unavailable",
                "External Workspace admission is unavailable.", false));
    }
}
