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
     * If listeners start here and this method then fails, times out or returns null without a Watch, it must
     * unsubscribe and revoke its own callbacks before returning while keeping prior writers excluded.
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
        var revoked = new AtomicBoolean();
        Object revokeLock = new Object();
        Runnable invalidate = () -> {
            synchronized (revokeLock) {
                lost.set(true);
                if (!revoked.get()) {
                    revoke.run();
                    revoked.set(true);
                }
            }
        };
        Watch watch = null;
        boolean acquired = false;
        Throwable pending = null;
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
        } catch (RuntimeException | Error failure) {
            pending = failure;
            throw failure;
        } finally {
            if (!acquired) {
                Throwable revokeFailure = null;
                try {
                    invalidate.run();
                } catch (RuntimeException | Error failure) {
                    revokeFailure = failure;
                }
                Throwable closeFailure = null;
                try {
                    if (watch != null && watch.subscription() != null) {
                        watch.subscription().close();
                    }
                } catch (Exception | Error failure) {
                    closeFailure = failure;
                }
                if (revokeFailure != null || closeFailure != null) {
                    boolean closeFailed = closeFailure != null;
                    Throwable cause = closeFailed ? closeFailure : revokeFailure;
                    var failure = new IllegalStateException(
                            closeFailed ? "Clone watch closure unconfirmed" : "Clone revoke failed", cause);
                    if (revokeFailure != null && closeFailed) {
                        failure.addSuppressed(revokeFailure);
                    }
                    if (pending != null) {
                        failure.addSuppressed(pending);
                    }
                    throw failure;
                }
            }
        }
    }
}
