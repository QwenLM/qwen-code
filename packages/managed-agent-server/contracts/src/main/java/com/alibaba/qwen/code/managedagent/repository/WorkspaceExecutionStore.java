package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.nio.file.Path;

public interface WorkspaceExecutionStore {
    public Path createdStorageRoot(String tenantId, String storageId);

    public boolean verifiedRecoveryEnabled();

    public void authorize(SessionRecord session);

    public void authorizeLifecycle(SessionRecord session, RuntimeLifecycleAuthority authority);

    public void authorizeLegacyClose(SessionRecord session);

    public void verifyMountForProbe(ContextBinding binding);

    public void authorizePassiveAttachment(SessionRecord session);

    public void authorizeCancellation(SessionRecord session);

    public void authorizeRecoveryCancellation(SessionRecord session,
            String turnId, String dispatchOwner);

    public void authorizeCommittedStop(SessionRecord session);

    public void authorizeActionResponse(SessionRecord session);

    public void claim(ContextBinding binding, RuntimeSessionRecord session);

    /** Claims the registered EXTERNAL Workspace member for a saved original binding. */
    public void claim(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    /** Held-state read that also checks the EXTERNAL Workspace member row. */
    public boolean isHeld(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    default void assertHeld(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository) {
        assertHeld(binding, session, saved, repository, false);
    }

    /** After a claim, a timeout cannot prove the worker did not activate the Workspace. */
    void assertHeld(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository, boolean afterClaim);

    public void release(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    public void assertOriginalExternal(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    public void releaseStopped(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    public void beginRewind(ContextBinding binding, RuntimeSessionRecord session);

    public void endRewind(ContextBinding binding, RuntimeSessionRecord session);

    public boolean hasPendingRewind(RuntimeSessionRecord session);

    public void assertHeld(ContextBinding binding, RuntimeSessionRecord session);

    public boolean isHeld(ContextBinding binding, RuntimeSessionRecord session);

    public void release(ContextBinding binding, RuntimeSessionRecord session);

    public void releaseMount(ContextBinding binding, RuntimeSessionRecord session);

    default void releaseConfined(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord runtime) {
        throw unavailable();
    }

    public String holdForMaintenance(ContextBinding binding, String maintenanceId,
            long claimGeneration);

    public void releaseMaintenance(ContextBinding binding, String maintenanceId,
            long claimGeneration, String executionId);

    public int releaseStaleMaintenance(long now, long resumableGraceMillis);

    public boolean hasHolder(RuntimeBindingRecord saved);

    public boolean canStopDrained(RuntimeBindingRecord saved);

    /** Whether the drained original may stop: EXTERNAL members keep their provider row. */
    public boolean canStopExternalDrained(RuntimeBindingRecord saved,
            RuntimeBindingRepository repository);

    public void releaseLost(RuntimeBindingRecord saved);

    public boolean isExternal(ContextBinding binding);

    public default boolean isExternalPackageWorkspace(ContextBinding binding) { return false; }

    public void authorizeExternal(SessionRecord session,
            RuntimeLifecycleAuthority authority);

    /** Authorizes a registered shared external Workspace without an owning Session. */
    public default void authorizeExternalWorkspace(String tenantId, String workspaceId,
            long workspaceGeneration, String actorId) {
        throw unavailable();
    }

    public void requireExternalExecution(ContextBinding binding);

    public static RuntimeBrokerException unavailable() {
        return new RuntimeBrokerException(409, "workspace_unavailable",
                "Workspace execution authority is unavailable.", false);
    }

    public static RuntimeBrokerException unavailable(Throwable cause) {
        return new RuntimeBrokerException(409, "workspace_unavailable",
                "Workspace execution authority is unavailable.", false, cause);
    }

    public static RuntimeBrokerException unavailableTransient(
            Throwable cause) {
        return new RuntimeBrokerException(409, "workspace_unavailable",
                "Workspace mount cannot be verified right now.", true,
                cause);
    }

    public static RuntimeBrokerException unavailablePendingGrant() {
        return new RuntimeBrokerException(409, "workspace_unavailable",
                "Workspace access grant or registry state is changing.", true);
    }
}
