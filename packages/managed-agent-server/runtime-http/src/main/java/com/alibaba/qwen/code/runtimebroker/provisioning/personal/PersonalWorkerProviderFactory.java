package com.alibaba.qwen.code.runtimebroker.provisioning.personal;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.PersonalWorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory;

import java.util.Set;

/** SPI factory registering the {@code personal-worker} outbound NAT provisioner. */
public final class PersonalWorkerProviderFactory implements RuntimeProviderFactory {
    @Override
    public Set<String> kinds() {
        return Set.of(RuntimeProviderKinds.PERSONAL_WORKER);
    }

    @Override
    public RuntimeProvisioner create(
            ManagedAgentSettings settings,
            RuntimeTransport transport,
            RuntimeProviderDependencies dependencies) {
        PersonalWorkerHttpAdapter adapter = null;
        if (transport instanceof HttpRuntimeTransport httpTransport) {
            adapter = httpTransport.personalWorkerAdapter();
        }
        return new PersonalWorkerRuntimeProvisioner(
                dependencies.personalWorker(), transport, adapter);
    }
}
