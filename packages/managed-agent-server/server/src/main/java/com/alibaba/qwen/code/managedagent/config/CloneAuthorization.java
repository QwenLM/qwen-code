package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.AuthenticatedManager;
import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.Inventory;
import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.RestartFence;
import com.alibaba.qwen.code.managedagent.config.ManagedGitCloneConfiguration.CloneCapacity;
import com.alibaba.qwen.code.managedagent.config.ManagedGitCloneConfiguration.CloneEgress;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;

import java.nio.file.Path;

final class CloneAuthorization implements CloneEgress, CloneCapacity, AutoCloseable {
    private final Inventory inventory;
    private final CloneEgressLease lease;
    private final LinuxExt4CloneCapacity capacity;
    private AutoCloseable ownership;
    private AutoCloseable subscription;

    CloneAuthorization(ManagedAgentSettings settings, Inventory inventory) {
        this.inventory = inventory;
        lease = new CloneEgressLease(inventory.binding(), settings);
        capacity = new LinuxExt4CloneCapacity(inventory.partition());
    }

    boolean start(RestartFence fence, AuthenticatedManager manager) {
        boolean ready = false;
        try {
            ownership = fence.acquireAfterReconciliation(inventory, lease::revoke);
            if (ownership != null) {
                subscription = manager.subscribe(inventory.binding(), lease::renew, lease::revoke);
                ready = subscription != null && live();
            }
            return ready;
        } finally {
            if (!ready) {
                close();
            }
        }
    }

    boolean matches(LocalGitCloneSupervisor supervisor) {
        var binding = inventory.binding();
        return binding.hostId().equals(supervisor.hostId()) && binding.bootId().equals(supervisor.bootId()) && live();
    }

    private boolean live() {
        var binding = inventory.binding();
        return githubOnly(binding.tenant(), binding.actor(), binding.version(), binding.socket(), binding.identity());
    }

    @Override
    public boolean githubOnly(String tenant, String actor, String version, Path socket, String identity) {
        return lease.githubOnly(tenant, actor, version, socket, identity);
    }

    @Override
    public boolean hardLimit(Path root, long bytes) {
        boolean allowed = false;
        try {
            allowed = capacity.hardLimit(root, bytes) && live();
            return allowed;
        } finally {
            if (!allowed) {
                lease.revoke();
            }
        }
    }

    @Override
    public synchronized void close() {
        lease.revoke();
        AutoCloseable subscribed = subscription;
        AutoCloseable owned = ownership;
        subscription = null;
        ownership = null;
        release(subscribed);
        release(owned);
    }

    private static void release(AutoCloseable handle) {
        if (handle != null) {
            try {
                handle.close();
            } catch (Exception | AssertionError | LinkageError unavailable) {
                System.getLogger(CloneAuthorization.class.getName()).log(System.Logger.Level.WARNING,
                        "Clone authorization cleanup unconfirmed");
            }
        }
    }
}
