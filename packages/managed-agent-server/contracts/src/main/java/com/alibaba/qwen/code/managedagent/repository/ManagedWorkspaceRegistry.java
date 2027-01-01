package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceActor;
import com.fasterxml.jackson.annotation.JsonInclude;

import java.nio.charset.StandardCharsets;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

public interface ManagedWorkspaceRegistry {
    public static void requireSessionVisibility(
            StoreModels.SessionRecord session,
            String actorId, ManagedWorkspaceRegistry workspaces) {
        if ("IMPORTING".equals(session.status())
                || (session.ownerOnly()
                        && !workspaces.isSessionOwner(session.tenantId(), actorId, session.sessionId()))) {
            throw new ManagedAgentException(
                    404, "session_not_found", "The Session was not found.");
        }
    }

    public boolean createdSession(String tenantId, String actorId, String sessionId);

    public boolean isSessionOwner(String tenantId, String actorId, String sessionId);

    public WorkspaceAccess accessOf(String tenantId, String actorId,
            String workspaceId);

    public boolean canRead(String tenantId, String actorId,
            String workspaceId);

    public List<WorkspaceSummary> listReadable(String tenantId,
            String actorId, String afterId, int limit);

    default List<WorkspaceSummary> listReadable(String tenantId,
            String actorId, String afterId, int limit, boolean includeRemoved) {
        return listReadable(tenantId, actorId, afterId, limit);
    }

    public WorkspaceSummary findReadable(String tenantId, String actorId,
            String workspaceId);

    public Map<String, ReadableGrant> findReadable(
            String tenantId, String actorId,
            Collection<String> workspaceIds);

    public WorkspaceSummary readableDefault(String tenantId,
            String actorId);

    public boolean bindingCurrent(String tenantId, String workspaceId,
            long generation, String storageId);

    /** Whether any registered EXTERNAL storage can host an external Workspace. */
    public boolean externalFilesAvailable();

    public boolean externalFilesAllowed(ContextBinding binding);

    /** All non-LOCAL/SSH_LOCAL storage ids, with a preview hint only for the registered owner. */
    default Map<String, Boolean> nonLocalFilePreviews(String tenantId, String actorId,
            Collection<String> storageIds) {
        return Map.of();
    }

    /** Whether this binding targets a registered EXTERNAL workspace storage. */
    default boolean isExternal(ContextBinding binding) {
        return false;
    }

    /** Whether this binding still identifies a registered, shared external package Workspace. */
    default boolean isExternalPackageWorkspace(ContextBinding binding) { return false; }

    /** Includes the operator opt-in and the negotiated Harness contract for a new launch. */
    default boolean externalPackageChildrenAllowed(ContextBinding binding) { return false; }

    /** Batch form of {@link #externalPackageChildrenAllowed(ContextBinding)} for one page. */
    default Map<ContextBinding, Boolean> externalPackageChildrenAllowed(
            Collection<ContextBinding> bindings) {
        Map<ContextBinding, Boolean> allowed = new HashMap<>(bindings.size() * 2);
        for (ContextBinding binding : bindings) {
            if (binding != null) {
                allowed.put(binding, externalPackageChildrenAllowed(binding));
            }
        }
        return allowed;
    }

    /** Effective profile for built-in creation, or null for a non-external Workspace. */
    String externalCreationProfile(String tenantId, String actorId, String workspaceId, boolean shellEnabled);

    /** Whether the external foreground-Shell profile is negotiated and current. */
    public boolean externalShellAllowed(ContextBinding binding);

    /** Whether the external foreground-Shell profile is negotiated at all. */
    public default boolean externalShellAvailable() {
        return false;
    }

    public record WorkspaceSummary(String workspaceId, String displayName,
            String state, boolean canCreateSession, String defaultCwdRelative, boolean canSelectDirectory,
            @JsonInclude(JsonInclude.Include.NON_EMPTY) List<String> gitOperations) {
        public WorkspaceSummary {
            gitOperations = gitOperations == null ? List.of() : List.copyOf(gitOperations);
        }

        public WorkspaceSummary(String workspaceId, String displayName, String state, boolean canCreateSession,
                String defaultCwdRelative, boolean canSelectDirectory) {
            this(workspaceId, displayName, state, canCreateSession, defaultCwdRelative, canSelectDirectory, List.of());
        }

        public WorkspaceSummary(String workspaceId, String displayName, String state, boolean canCreateSession) {
            this(workspaceId, displayName, state, canCreateSession, ".", false);
        }
    }

    public record ReadableGrant(String workspaceId, long workspaceGeneration,
            String storageId, boolean canCreateSession) {
    }

    public ResolvedBinding resolveForCreation(String tenantId,
            String actorId, WorkspaceSelection selection);

    public record ResolvedBinding(ContextBinding binding, String configRef,
            String policyRef) {
    }

    public static byte[] actorKey(String tenantId, String actorId) {
        return new WorkspaceActor(tenantId, actorId).getActorId()
                .getBytes(StandardCharsets.UTF_8);
    }
}
