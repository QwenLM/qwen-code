package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ResolvedBinding;

final class CreationToolProfile {
    private CreationToolProfile() {}

    static String resolve(AgentSessionPolicies sessionPolicies, JdbcManagedWorkspaceRegistry workspaces,
            boolean privateRootEnabled, String tenantId, String actorId, String agentId,
            String requestedRevision, String workspaceId) {
        AgentSessionPolicies.AgentPin pin = sessionPolicies.resolveAgentPin(tenantId, agentId, requestedRevision, true);
        if (!WorkspaceToolProfiles.isPublicShell(pin.toolProfile())
                && !WorkspaceToolProfiles.MCP.equals(pin.toolProfile())) {
            return pin.toolProfile();
        }
        ResolvedBinding workspace = workspaces.resolveForCreation(
                tenantId, actorId, new com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection(workspaceId, "."));
        boolean external = workspaces.isExternal(workspace.binding());
        if (external) {
            return ExternalWorkspaceSessionPolicies.externalProfileAllowedOrRefuse(
                    workspaces, workspace.binding(), WorkspaceToolProfiles.SHELL)
                    ? pin.toolProfile() : null;
        }
        boolean privateRoot = privateRootEnabled && !external && !sessionPolicies.isSshWorkspace(workspace.binding());
        return privateRoot ? WorkspaceToolProfiles.CONFINED_SHELL : pin.toolProfile();
    }
}
