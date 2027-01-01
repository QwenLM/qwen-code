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
    interface CoordinatedManager extends AuthenticatedManager {
        void lost();
    }

    private final Inventory inventory;
    private final CloneEgressLease lease;
    private final LinuxExt4CloneCapacity capacity;
    private boolean started;
    private boolean revoked;
    private CoordinatedManager coordination;
    private AutoCloseable ownership;
    private AutoCloseable subscription;

    CloneAuthorization(ManagedAgentSettings settings, Inventory inventory) {
        this.inventory = inventory;
        lease = new CloneEgressLease(inventory.binding(), settings);
        capacity = new LinuxExt4CloneCapacity(inventory.partition());
    }

    boolean start(RestartFence fence, AuthenticatedManager manager) {
        synchronized (this) {
            if (started || revoked) {
                return false;
            }
            started = true;
            if (manager instanceof CoordinatedManager coordinated) {
                coordination = coordinated;
            }
        }
        AutoCloseable owned = null;
        AutoCloseable subscribed = null;
        boolean ready = false;
        try {
            owned = fence.acquireAfterReconciliation(inventory, this::revoke);
            synchronized (this) {
                if (owned == null || revoked) {
                    return false;
                }
            }
            subscribed = manager.subscribe(inventory.binding(), proof -> {
                lease.renew(proof);
                live();
            }, this::revoke);
            if (subscribed == null || !live()) {
                return false;
            }
            synchronized (this) {
                if (revoked) {
                    return false;
                }
                ownership = owned;
                subscription = subscribed;
                ready = true;
                return true;
            }
        } finally {
            if (!ready) {
                revoke();
                release(subscribed);
                release(owned);
            }
        }
    }

    private void revoke() {
        CoordinatedManager notify;
        synchronized (this) {
            if (revoked) {
                return;
            }
            revoked = true;
            lease.revoke();
            notify = coordination;
        }
        if (notify != null) {
            try {
                notify.lost();
            } catch (RuntimeException | AssertionError | LinkageError unavailable) {
                System.getLogger(CloneAuthorization.class.getName()).log(System.Logger.Level.WARNING,
                        "Clone loss propagation unconfirmed");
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
        if (lease.githubOnly(tenant, actor, version, socket, identity)) {
            return true;
        }
        revoke();
        return false;
    }

    @Override
    public boolean hardLimit(Path root, long bytes) {
        boolean allowed = false;
        try {
            allowed = capacity.hardLimit(root, bytes) && live();
            return allowed;
        } finally {
            if (!allowed) {
                revoke();
            }
        }
    }

    @Override
    public void close() {
        revoke();
        AutoCloseable subscribed;
        AutoCloseable owned;
        synchronized (this) {
            subscribed = subscription;
            owned = ownership;
            subscription = null;
            ownership = null;
        }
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
