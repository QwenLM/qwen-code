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
        boolean personal = settings.getPersonalWorker().isEnabled()
                || RuntimeProviderKinds.PERSONAL_WORKER.equals(primary);
        Set<String> selected = new LinkedHashSet<>();
        if (RuntimeProviderKinds.SSH_PROCESS.equals(primary)) {
            if (!nodes) {
                throw new IllegalStateException("SSH Runtime requires configured nodes");
            }
            selected.add(primary);
        } else if (nodes) {
            if (!RuntimeProviderKinds.LOCAL_PROCESS.equals(primary)) {
                throw new IllegalStateException("SSH nodes require local-process or ssh-process provisioning");
            }
            selected.add(primary);
            selected.add(RuntimeProviderKinds.SSH_PROCESS);
        } else {
            selected.add(primary);
        }
        if (personal) {
            selected.add(RuntimeProviderKinds.PERSONAL_WORKER);
        }
        return new RuntimeBackendSelection(selected);
    }

    public boolean includes(String kind) {
        return kinds.contains(kind);
    }
}
