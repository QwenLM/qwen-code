package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import com.alibaba.qwen.code.managedagent.config.LinuxExt4CloneCapacity.Expected;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Bean;
import org.springframework.lang.Nullable;

import java.util.function.Consumer;

public class CloneAuthorizationConfiguration {
    private static final Logger LOG = LoggerFactory.getLogger(CloneAuthorizationConfiguration.class);

    record Inventory(Binding binding, Expected partition) {
    }

    interface ProtectedLauncher {
        Inventory verifiedInventory();
    }

    interface RestartFence {
        AutoCloseable acquireAfterReconciliation(Inventory inventory, Runnable revoke);
    }

    interface AuthenticatedManager {
        AutoCloseable subscribe(Binding binding, Consumer<Proof> renew, Runnable revoke);
    }

    @Bean
    @Nullable
    CloneAuthorization cloneAuthorization(ManagedAgentSettings settings, @Nullable ProtectedLauncher launcher,
            @Nullable RestartFence fence, @Nullable AuthenticatedManager manager) {
        var broker = settings.getRuntimeBroker();
        if (launcher == null || fence == null || manager == null || !broker.isEnabled()
                || !"local-process".equals(broker.getProvisioner()) || !"Linux".equals(System.getProperty("os.name"))) {
            return null;
        }
        return connect(settings, launcher, fence, manager);
    }

    @Nullable
    static CloneAuthorization connect(ManagedAgentSettings settings, ProtectedLauncher launcher,
            RestartFence fence, AuthenticatedManager manager) {
        try {
            var inventory = launcher.verifiedInventory();
            if (inventory == null || inventory.binding() == null || !inventory.binding().valid()
                    || inventory.partition() == null || inventory.partition().boot() == null
                    || !inventory.partition().boot().toString().equals(inventory.binding().bootId())) {
                return null;
            }
            var authorization = new CloneAuthorization(settings, inventory);
            return authorization.start(fence, manager) ? authorization : null;
        } catch (RuntimeException | AssertionError | LinkageError unavailable) {
            LOG.warn("Clone authorization startup failed ({})", unavailable.getClass().getSimpleName());
            return null;
        }
    }
}
