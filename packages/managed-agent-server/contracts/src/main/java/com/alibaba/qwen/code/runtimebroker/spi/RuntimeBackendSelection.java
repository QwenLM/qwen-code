package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

import java.util.LinkedHashSet;
import java.util.Set;

/** The configured execution backends, independent of classpath discovery. */
public record RuntimeBackendSelection(Set<String> kinds) {
    public RuntimeBackendSelection {
        kinds = Set.copyOf(kinds);
    }

    public static RuntimeBackendSelection from(ManagedAgentSettings settings) {
        var broker = settings.getRuntimeBroker();
        if (broker.privateRootfs() != null && (!broker.isEnabled()
                || !RuntimeProviderKinds.LOCAL_PROCESS.equals(broker.getProvisioner()))) {
            throw new IllegalStateException("Private-root confinement requires an enabled local Runtime Broker.");
        }
        if (!broker.isEnabled()) {
            return new RuntimeBackendSelection(Set.of());
        }
        String primary = broker.getProvisioner();
        boolean nodes = !broker.getSsh().getNodes().isEmpty();
        boolean externalCompanion = broker.isExternalWorkspaceCompanionEnabled();
        if (externalCompanion && broker.privateRootfs() != null) {
            throw new IllegalStateException(
                    "Private-root confinement cannot be combined with external-workspace companion provisioning.");
        }
        Set<String> kinds = new LinkedHashSet<>();
        if (RuntimeProviderKinds.SSH_PROCESS.equals(primary)) {
            if (!nodes) {
                throw new IllegalStateException("SSH Runtime requires configured nodes");
            }
            kinds.add(primary);
        } else if (nodes) {
            if (!RuntimeProviderKinds.LOCAL_PROCESS.equals(primary)) {
                throw new IllegalStateException("SSH nodes require local-process or ssh-process provisioning");
            }
            kinds.add(primary);
            kinds.add(RuntimeProviderKinds.SSH_PROCESS);
        } else {
            kinds.add(primary);
        }
        if (externalCompanion) {
            if (!RuntimeProviderKinds.LOCAL_PROCESS.equals(primary)
                    && !RuntimeProviderKinds.SSH_PROCESS.equals(primary)
                    && !RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(primary)) {
                throw new IllegalStateException(
                        "External Workspace companion requires local-process, ssh-process,"
                                + " or external-workspace provisioning");
            }
            kinds.add(RuntimeProviderKinds.EXTERNAL_WORKSPACE);
        }
        return new RuntimeBackendSelection(kinds);
    }

    public boolean includes(String kind) {
        return kinds.contains(kind);
    }
}
