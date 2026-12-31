package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.Inventory;
import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.RestartFence;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain.Claim;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain.Clearance;

import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

final class CloneRestartFence implements RestartFence {
    /**
     * Independent authority only: authenticate this challenge and both claims against the pinned catalog.
     * Permanently exclude prior writers and reconnects, drain their DB transactions, then attest the full
     * disk inventory including markers and absence of unpublished roots. Watch loss must invoke lost.
     */
    interface Witness {
        Watch afterOfflineDrain(Inventory inventory, UUID challenge, Runnable lost);
    }

    record Watch(UUID challenge, Clearance clearance, AutoCloseable subscription) {}

    private final Witness witness;
    private final CloneColdDrain drain;

    CloneRestartFence(Witness witness, CloneColdDrain drain) {
        this.witness = witness;
        this.drain = drain;
    }

    @Override
    public AutoCloseable acquireAfterReconciliation(Inventory inventory, Runnable revoke) {
        var binding = inventory.binding();
        var successor = new Claim(binding.generation(), binding.instanceId(), CloneInventoryDigest.of(inventory));
        UUID challenge = UUID.randomUUID();
        var lost = new AtomicBoolean();
        Runnable invalidate = () -> {
            if (lost.compareAndSet(false, true)) {
                revoke.run();
            }
        };
        Watch watch = null;
        boolean acquired = false;
        RuntimeException pending = null;
        try {
            watch = witness.afterOfflineDrain(inventory, challenge, invalidate);
            if (watch == null || watch.subscription() == null || !challenge.equals(watch.challenge())) {
                return null;
            }
            var clearance = watch.clearance();
            acquired = clearance != null && successor.equals(clearance.successor())
                    && binding.tenant().equals(clearance.tenant()) && binding.actor().equals(clearance.actor())
                    && !lost.get() && drain.acquire(clearance) && !lost.get();
            return acquired ? watch.subscription() : null;
        } catch (RuntimeException failure) {
            pending = failure;
            throw failure;
        } finally {
            if (!acquired) {
                RuntimeException revokeFailure = null;
                try {
                    invalidate.run();
                } catch (RuntimeException failure) {
                    revokeFailure = failure;
                }
                try {
                    if (watch != null && watch.subscription() != null) {
                        watch.subscription().close();
                    }
                } catch (Exception closeFailure) {
                    var failure = new IllegalStateException("Clone watch closure unconfirmed", closeFailure);
                    if (pending != null) {
                        failure.addSuppressed(pending);
                    }
                    if (revokeFailure != null) {
                        failure.addSuppressed(revokeFailure);
                    }
                    throw failure;
                }
                if (revokeFailure != null) {
                    if (pending != null) {
                        revokeFailure.addSuppressed(pending);
                    }
                    throw revokeFailure;
                }
            }
        }
    }
}
