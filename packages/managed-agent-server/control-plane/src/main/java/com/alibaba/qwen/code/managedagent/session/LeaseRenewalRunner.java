package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;

import java.time.Duration;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/**
 * Shared in-process dispatch deduplication and daemon lease-renewal scheduler
 * for control-plane coordinators and workspace services.
 */
public final class LeaseRenewalRunner implements AutoCloseable {
    private final String owner;
    private final Set<String> active = ConcurrentHashMap.newKeySet();
    private final ScheduledExecutorService renewals;

    public LeaseRenewalRunner(String threadName) {
        this(UUID.randomUUID().toString(), threadName);
    }

    public LeaseRenewalRunner(String owner, String threadName) {
        // The owner lands in VARCHAR(128) claim/dispatch columns; refuse a
        // PAD SPACE fold of another holder's identity at the boundary.
        this.owner = BrokerValues
                .requireWorkerOwner(owner, "owner");
        Objects.requireNonNull(threadName, "threadName");
        this.renewals = Executors.newSingleThreadScheduledExecutor(task -> {
            Thread thread = new Thread(task, threadName);
            thread.setDaemon(true);
            return thread;
        });
    }

    public String owner() {
        return owner;
    }

    public static String scopedKey(String tenantId, String sessionId, String id) {
        return tenantId + "\n" + sessionId + "\n" + id;
    }

    /**
     * Submits {@code work} to {@code executor} if {@code key} is not already
     * active in this instance, always clearing the active guard once {@code work}
     * finishes or submission fails.
     */
    public boolean dispatchOnce(ExecutorService executor, String key, Runnable work) {
        if (!active.add(key)) {
            return false;
        }
        try {
            executor.execute(() -> {
                try {
                    work.run();
                } finally {
                    active.remove(key);
                }
            });
            return true;
        } catch (RuntimeException error) {
            active.remove(key);
            throw error;
        }
    }

    public static long renewalPeriodMillis(Duration leaseDuration) {
        return Math.max(1L, leaseDuration.toMillis() / 3L);
    }

    public static long renewalPeriodMillis(Duration renewInterval, Duration leaseDuration) {
        return Math.max(1L, Math.min(renewInterval.toMillis(), leaseDuration.toMillis() / 3L));
    }

    public RenewalHandle startFixedDelay(Duration leaseDuration, long periodMillis,
            BooleanSupplier renew, Consumer<RuntimeException> onError)
            throws RejectedExecutionException {
        AtomicBoolean leaseLost = new AtomicBoolean();
        ScheduledFuture<?> future = renewals.scheduleWithFixedDelay(
                renewal(leaseDuration, periodMillis, leaseLost, renew, () -> {}, onError),
                periodMillis, periodMillis, TimeUnit.MILLISECONDS);
        return new RenewalHandle(leaseLost, future);
    }

    public RenewalHandle startFixedRate(Duration leaseDuration, long periodMillis,
            BooleanSupplier renew, Runnable onRenewed, Consumer<RuntimeException> onError)
            throws RejectedExecutionException {
        AtomicBoolean leaseLost = new AtomicBoolean();
        ScheduledFuture<?> future = renewals.scheduleAtFixedRate(
                renewal(leaseDuration, periodMillis, leaseLost, renew, onRenewed, onError),
                periodMillis, periodMillis, TimeUnit.MILLISECONDS);
        return new RenewalHandle(leaseLost, future);
    }

    // A refused renewal proves the lease is gone. A failed one proves nothing:
    // the lease stays held until the next attempt could no longer reach it.
    private static Runnable renewal(Duration leaseDuration, long periodMillis,
            AtomicBoolean leaseLost, BooleanSupplier renew, Runnable onRenewed,
            Consumer<RuntimeException> onError) {
        long retryableNanos = TimeUnit.MILLISECONDS.toNanos(leaseDuration.toMillis() - periodMillis);
        AtomicLong renewedAt = new AtomicLong(System.nanoTime());
        return () -> {
            long startedAt = System.nanoTime();
            try {
                if (!renew.getAsBoolean()) {
                    leaseLost.set(true);
                } else if (!leaseLost.get()) {
                    renewedAt.set(startedAt);
                    onRenewed.run();
                }
            } catch (RuntimeException error) {
                if (System.nanoTime() - renewedAt.get() >= retryableNanos) {
                    leaseLost.set(true);
                }
                onError.accept(error);
            }
        };
    }

    public ScheduledFuture<?> scheduleWithFixedDelay(Runnable command, long periodMillis)
            throws RejectedExecutionException {
        return renewals.scheduleWithFixedDelay(
                command, periodMillis, periodMillis, TimeUnit.MILLISECONDS);
    }

    @Override
    public void close() {
        renewals.shutdownNow();
    }

    public static final class RenewalHandle implements AutoCloseable {
        private final AtomicBoolean leaseLost;
        private final ScheduledFuture<?> future;

        RenewalHandle(AtomicBoolean leaseLost, ScheduledFuture<?> future) {
            this.leaseLost = leaseLost;
            this.future = future;
        }

        public AtomicBoolean leaseLost() {
            return leaseLost;
        }

        public boolean isLive() {
            return !leaseLost.get();
        }

        @Override
        public void close() {
            future.cancel(false);
        }
    }
}
