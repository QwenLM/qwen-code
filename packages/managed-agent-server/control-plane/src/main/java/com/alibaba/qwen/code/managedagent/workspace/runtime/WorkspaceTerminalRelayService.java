package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerWorkspaceService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

/**
 * Resolves the Runtime a Managed Web Terminal relays to. The handshake
 * admission (readable, active, Shell, OPERATOR) is owned by
 * {@link ManagedAgentService#admitTerminalSession}; this service adds the
 * terminal deployment opt-in and requires the Session's own binding to be
 * READY, undrained and terminal-capable. Every ambiguous or non-terminal
 * state fails closed; the relay never falls back to another Runtime.
 */
public final class WorkspaceTerminalRelayService {
    private final ManagedAgentService sessions;
    private final RuntimeBrokerOperations broker;
    private final ManagedAgentSettings settings;
    private final PersonalWorkerWorkspaceService personalWorkspaces;

    public WorkspaceTerminalRelayService(ManagedAgentService sessions,
            RuntimeBrokerOperations broker, ManagedAgentSettings settings) {
        this(sessions, broker, settings, null);
    }

    public WorkspaceTerminalRelayService(ManagedAgentService sessions,
            RuntimeBrokerOperations broker, ManagedAgentSettings settings,
            PersonalWorkerWorkspaceService personalWorkspaces) {
        this.sessions = sessions;
        this.broker = broker;
        this.settings = settings;
        this.personalWorkspaces = personalWorkspaces;
    }

    /** The admitted, terminal-capable binding the relay connects to. */
    public RuntimeBindingRecord admit(String tenantId, String actorId,
            String sessionId) {
        requireEnabled();
        sessions.admitTerminalSession(tenantId, actorId, sessionId);
        return terminalBinding(tenantId, sessionId);
    }

    /**
     * Admits a user-initiated {@code !cmd} shell command on either a local
     * terminal-capable worker (when {@code web-terminal} is enabled) or an
     * external shell worker (when {@code external-user-shell} is explicitly
     * enabled). Never weakens interactive WebSocket terminal admission.
     */
    public RuntimeBindingRecord admitUserShell(String tenantId, String actorId,
            String sessionId) {
        boolean webTerminal = settings.getRuntimeBroker().isWebTerminal();
        boolean externalUserShell = settings.getRuntimeBroker().isExternalUserShell();
        if (!webTerminal && !externalUserShell) {
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "Managed user shell commands are not enabled.");
        }
        sessions.admitTerminalSession(tenantId, actorId, sessionId);
        RuntimeBindingRecord binding =
                broker.findLatestBindingByHarnessSession(tenantId, sessionId);
        if (binding == null && externalUserShell) {
            try {
                binding = broker.findBindingForHarnessSession(tenantId, sessionId)
                        .toCompletableFuture().join();
            } catch (RuntimeException ignored) {
                binding = null;
            }
        }
        if (binding == null
                || binding.getState() != RuntimeBindingRecord.State.READY
                || binding.isDrainRequested()
                || binding.getLease() == null
                || binding.getRequest() == null
                || binding.getRequest().getScope() == null) {
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "The Session runtime does not admit user shell commands.");
        }
        String digest = binding.getRequest().getScope().getCapabilityDigest();
        boolean allowed = (webTerminal && WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST.equals(digest))
                || (externalUserShell && isExternalUserShellDigest(digest));
        if (!allowed) {
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "The Session runtime does not admit user shell commands.");
        }
        if (RuntimeProviderKinds.PERSONAL_WORKER.equals(binding.getRequest().getProvisionerKind())
                && (personalWorkspaces == null
                        || !personalWorkspaces.isUserShellCapableForScope(
                                binding.getRequest().getScope(),
                                binding.getRequest().getStorageId()))) {
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "The personal worker device does not admit user shell commands.");
        }
        return binding;
    }

    static boolean isExternalUserShellDigest(String digest) {
        return WorkspaceExecutionProfile.isExternalShell(digest)
                || ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST.equals(digest);
    }

    /** The Session's current terminal-capable binding. The upgrade re-reads
     * it here because a ticket names the binding but never stores its lease. */
    public RuntimeBindingRecord terminalBinding(String tenantId, String sessionId) {
        requireEnabled();
        RuntimeBindingRecord binding =
                broker.findLatestBindingByHarnessSession(tenantId, sessionId);
        if (binding == null) {
            try {
                binding = broker.findBindingForHarnessSession(tenantId, sessionId)
                        .toCompletableFuture().join();
            } catch (RuntimeException ignored) {
                binding = null;
            }
        }
        if (binding == null
                || binding.getState() != RuntimeBindingRecord.State.READY
                || binding.isDrainRequested()
                || binding.getLease() == null
                || binding.getRequest() == null
                || !WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST.equals(
                        binding.getRequest().getScope().getCapabilityDigest())) {
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "The Session runtime does not admit a terminal.");
        }
        if (RuntimeProviderKinds.PERSONAL_WORKER.equals(binding.getRequest().getProvisionerKind())
                && (personalWorkspaces == null
                        || !personalWorkspaces.isTerminalCapableForScope(
                                binding.getRequest().getScope(),
                                binding.getRequest().getStorageId()))) {
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "The personal worker device does not admit a live terminal.");
        }
        return binding;
    }

    private void requireEnabled() {
        if (!settings.getRuntimeBroker().isWebTerminal()) {
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "The Managed web terminal is not enabled.");
        }
    }
}
