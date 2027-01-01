package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.Collection;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

/** Control-plane lifecycle bridge to the configured Runtime backend. */
public interface RuntimeWarmer {
    /** Whether this host provides Runtime warm-up; this is not a readiness probe. */
    public boolean isEnabled();

    /**
     * Prepares the binding for the original Harness Session. Completion means
     * warm-up finished; callers must still acquire their execution binding.
     * A retired Session fails instead of creating a replacement Session.
     */
    public CompletionStage<Void> warm(String sessionId);

    /** Whether this Session already holds a recently confirmed live binding, whose container was not deleted since. */
    default boolean isWarm(String sessionId) {
        return false;
    }

    default CompletionStage<Void> retryInitialWorkspaceRuntime(String tenantId, String sessionId) {
        return CompletableFuture.failedFuture(WorkspaceExecutionStore.unavailable());
    }

    /**
     * Retires Session admission during close/delete. Completion alone is not
     * proof that a worker stopped or Workspace storage may be released; those
     * operations use the explicit Workspace lifecycle methods below.
     */
    public CompletionStage<Void> drain(String sessionId);

    public default boolean supportsWorkspaceClose() {
        return false;
    }

    default boolean supportsWorkspaceClose(String profile) {
        return !WorkspaceToolProfiles.isExternal(profile)
                && supportsWorkspaceClose();
    }

    public default boolean supportsWorkspaceClose(ContextBinding binding) {
        return supportsWorkspaceClose();
    }

    public static boolean supportsClose(RuntimeWarmer warmer, ContextBinding binding) {
        return warmer != null && warmer.supportsWorkspaceClose(binding);
    }

    public default void requestWorkspaceClose(String tenantId, String sessionId) {
        throw new UnsupportedOperationException("Workspace close is unavailable");
    }

    public default CompletionStage<Void> closeWorkspace(String tenantId, String sessionId) {
        return CompletableFuture.failedFuture(
                new UnsupportedOperationException("Workspace close is unavailable"));
    }

    public default CompletionStage<List<RuntimeDrainReceipt>> drainHarnessReceipts(String tenantId, String sessionId) {
        return CompletableFuture.failedFuture(new UnsupportedOperationException("Drain receipts are unavailable"));
    }

    public default CompletionStage<Void> drainWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return CompletableFuture.failedFuture(
                new UnsupportedOperationException("Workspace resource drain is unavailable"));
    }

    public default CompletionStage<Void> prepareWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return CompletableFuture.failedFuture(
                new UnsupportedOperationException("Workspace resource preparation is unavailable"));
    }

    public default CompletionStage<Void> recoverStoppedWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return CompletableFuture.failedFuture(
                new UnsupportedOperationException("Stopped Workspace recovery is unavailable"));
    }

    /**
     * The W2 settlement probe: verifies the target directory of a cwd
     * change against the administrator mount mapping, its continuity and
     * the storage guard, without claiming storage or contacting a worker.
     * A warmer without a Workspace Runtime cannot answer it; admission is
     * gated on the workspace-files deployment shape, which requires one.
     * The refusal is a terminal workspace_unavailable, never a retry.
     */
    public default void verifyWorkspaceCwdTarget(ContextBinding binding,
            String targetCwdRelative) {
        throw WorkspaceExecutionStore.unavailable();
    }

    public default boolean supportsWorkspaceContextChange(ContextBinding binding) {
        return true;
    }

    /**
     * The child Workspace capability of the isolation slice (#13753 I1),
     * or null when this host cannot create a child Workspace: it is off
     * by default and needs a control plane that mounts the storage.
     */
    public default ChildWorkspaceProvider childWorkspaces() {
        return null;
    }

    /** Records extension package digests already verified on a prewarmed Worker binding. */
    public default void recordPrewarmedDigests(RuntimeBindingRecord binding, Collection<String> digests) {
    }

    /**
     * Pre-populates and pre-materializes content-addressed extension packages into a ready Worker
     * cache ahead of the first prompt. Returns the digests confirmed present on the Worker.
     */
    public default CompletionStage<Set<String>> prewarmExtensionPackages(
            RuntimeBindingRecord binding, Collection<ManagedExtensionPackages.Pin> pins) {
        return CompletableFuture.completedFuture(Set.of());
    }

    /**
     * Best-effort asynchronous pre-warming of pinned extension packages into an already-ready
     * workspace binding without provisioning a new Worker.
     */
    public default void prewarmReadyWorkspaceExtensions(
            String tenantId, String sessionId, Collection<ManagedExtensionPackages.Pin> pins) {
    }

    /** Clears cached package-presence assumptions for a restarted or retired Worker lease. */
    public default void invalidateConfirmedDigests(String leaseId) {
    }
}
