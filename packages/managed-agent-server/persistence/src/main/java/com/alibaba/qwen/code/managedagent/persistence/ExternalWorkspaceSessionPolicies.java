package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.List;
import java.util.Set;

/**
 * External-Workspace admission eligibility, split out of the session policy
 * aggregates along the external-workspace seam.
 */
final class ExternalWorkspaceSessionPolicies {
    private ExternalWorkspaceSessionPolicies() {
    }

    /**
     * Admission-side eligibility read, per profile. Shell answers on its own
     * flag and its own negotiation, so an operator that qualified files never
     * gains Shell through this path. The registry predicate throws so execution
     * paths fail closed; on admission an unreadable or drifted registration is a
     * permanent record defect, so the caller answers its own 409 instead of the
     * registry's retryable 503.
     */
    static boolean externalProfileAllowedOrRefuse(JdbcManagedWorkspaceRegistry workspaces,
            ContextBinding binding, String profile) {
        try {
            if (WorkspaceToolProfiles.isPublicShell(profile)) {
                return workspaces.externalExtensionsAllowed(binding);
            }
            return WorkspaceToolProfiles.isExternalShell(profile)
                    ? workspaces.externalShellAllowed(binding)
                    : workspaces.externalFilesAllowed(binding);
        } catch (RuntimeBrokerException unreadable) {
            return false;
        }
    }

    /**
     * Workspace resolution precedes the profile choice, so it admits either
     * negotiated external profile. The registry predicate throws so execution
     * paths fail closed; on admission an unreadable or drifted registration is
     * a permanent record defect, so the caller answers its own 409 instead of
     * the registry's retryable 503.
     */
    static boolean externalExecutionAllowedOrRefuse(JdbcManagedWorkspaceRegistry workspaces,
            ContextBinding binding) {
        try {
            return workspaces.externalExecutionAllowed(binding);
        } catch (RuntimeBrokerException unreadable) {
            return false;
        }
    }

    static String defaultProfile(JdbcManagedWorkspaceRegistry workspaces, ContextBinding binding) {
        return externalProfileAllowedOrRefuse(workspaces, binding, WorkspaceToolProfiles.EXTERNAL_SHELL)
                ? WorkspaceToolProfiles.EXTERNAL_SHELL : WorkspaceToolProfiles.EXTERNAL_FILES;
    }

    /**
     * Resolve the revision and compile the stored definition before Workspace
     * resolution. External-profile eligibility and requested approval/plan
     * options are checked after the Workspace determines the effective profile.
     * The effective pin then passes the same requested-approval selection the
     * admission path applied inline.
     */
    static AgentSessionPolicies.AgentPin creationPin(boolean external, JdbcManagedWorkspaceRegistry workspaces, ContextBinding binding,
            AgentSessionPolicies.AgentPin resolvedPin, SessionCreationCommand command) {
        AgentSessionPolicies.AgentPin effective = resolvedPin;
        String requested = command.requestedToolProfile();
        boolean builtIn = "qwen-code".equals(command.agentId()) && resolvedPin.digest() == null;
        if (external && (requested == null || WorkspaceToolProfiles.SHELL.equals(requested))) {
            if ((requested == null || builtIn)
                    && WorkspaceToolProfiles.hasAgentIdentity(command.agentId(), resolvedPin.digest())
                    && WorkspaceToolProfiles.isPublicShell(resolvedPin.toolProfile())
                    && externalProfileAllowedOrRefuse(workspaces, binding, resolvedPin.toolProfile())) {
                return selectApprovalMode(resolvedPin, command.requestedApprovalMode(), command.approvalSelectionSupported());
            }
            if (WorkspaceToolProfiles.SHELL.equals(requested)) {
                throw AgentSessionPolicies.workspaceExecutionUnavailable();
            }
        }
        if (external) {
            String profile = resolvedPin.digest() != null ? resolvedPin.toolProfile()
                    : requested == null
                            ? defaultProfile(workspaces, binding)
                            : requested;
            if (!WorkspaceToolProfiles.isExternal(profile)
                    || !WorkspaceToolProfiles.hasAgentIdentity(command.agentId(), resolvedPin.digest())
                    || !externalProfileAllowedOrRefuse(workspaces, binding, profile)
                    || Boolean.TRUE.equals(command.requestedPlanMode()) || command.extensionPins() != null
                    || command.memoryStoreId() != null
                    || command.input().stream().anyMatch(block -> !Set.of("input_text", "text").contains(block.get("type")))) {
                throw AgentSessionPolicies.workspaceExecutionUnavailable();
            }
            // The deployment's configured default reaches this path too, so the
            // profile's published modes also apply when the caller omits a selection.
            // A published Shell definition must start from an asking policy (#13271);
            // only the Session owner may later select classifier auto or Full Access.
            boolean pinned = resolvedPin.digest() != null;
            if (!WorkspaceToolProfiles.admitsExternalApprovalMode(profile, resolvedPin.approvalMode())
                    || (WorkspaceToolProfiles.requiresExternalShellApprovalSelection(
                            profile, resolvedPin.approvalMode())
                            && (pinned || !command.externalShellApprovalSelectionSupported()))) {
                throw AgentSessionPolicies.workspaceExecutionUnavailable();
            }
            if (builtIn) {
                effective = new AgentSessionPolicies.AgentPin(resolvedPin.revision(), null, resolvedPin.approvalMode(),
                        profile, false, false, command.skills());
            }
        } else if (requested != null || WorkspaceToolProfiles.isExternal(resolvedPin.toolProfile())) {
            throw AgentSessionPolicies.workspaceExecutionUnavailable();
        }
        boolean selectionSupported = WorkspaceToolProfiles.isExternalShell(effective.toolProfile())
                ? command.externalShellApprovalSelectionSupported()
                : command.approvalSelectionSupported();
        return selectApprovalMode(effective, command.requestedApprovalMode(), selectionSupported);
    }

    /** The requested approval mode, checked against the modes this pin publishes. */
    static AgentSessionPolicies.AgentPin selectApprovalMode(AgentSessionPolicies.AgentPin pin,
            String requested, boolean supported) {
        if (requested == null) {
            return pin;
        }
        List<String> available = AgentSessionPolicies.availableApprovalModes(pin, supported);
        if (!available.contains(requested)) {
            throw WorkspaceToolProfiles.unsupportedApprovalMode(
                    "The selected approval mode is not available for this Agent.", available);
        }
        return new AgentSessionPolicies.AgentPin(pin.revision(), pin.digest(), requested, pin.toolProfile(),
                pin.hooks(), pin.mcp(), pin.skills());
    }

    /** The legacy v1 close refusal exempts an external-files Session on its registered EXTERNAL Workspace. */
    static boolean admitsLegacyClose(SessionRecord session, JdbcManagedWorkspaceRegistry workspaces) {
        return WorkspaceToolProfiles.isExternal(session.toolProfile()) && workspaces.isExternal(session.workspace());
    }

    static boolean admitsExtensionTurn(JdbcManagedWorkspaceRegistry workspaces, AgentSessionQueries sessions,
            String actorId, SessionRecord session) {
        return WorkspaceToolProfiles.isPublicShell(session.toolProfile())
                && WorkspaceToolProfiles.hasAgentIdentity(session.agentId(), session.agentDefinitionDigest())
                && externalProfileAllowedOrRefuse(workspaces, session.workspace(), session.toolProfile())
                && sessions.findChildLineage(session.tenantId(), session.sessionId()) == null
                && workspaces.accessOf(session.tenantId(), actorId, session.workspace().getWorkspaceId()).canCreate();
    }

    /**
     * Whether an external Session's own approval selection is refused: its
     * registered profile stopped allowing it, or the Session became a child
     * lineage whose policy belongs to its parent. A non-external Session is
     * never refused here.
     */
    static boolean refusesApprovalSelection(SessionRecord session,
            JdbcManagedWorkspaceRegistry workspaces, AgentSessionQueries sessionQueries) {
        if (WorkspaceToolProfiles.isPublicShell(session.toolProfile()) && workspaces.isExternal(session.workspace())) {
            return !externalProfileAllowedOrRefuse(workspaces, session.workspace(), session.toolProfile());
        }
        return WorkspaceToolProfiles.isExternal(session.toolProfile())
                && (!externalProfileAllowedOrRefuse(workspaces, session.workspace(), session.toolProfile())
                        || sessionQueries.findChildLineage(session.tenantId(), session.sessionId()) != null);
    }
}
