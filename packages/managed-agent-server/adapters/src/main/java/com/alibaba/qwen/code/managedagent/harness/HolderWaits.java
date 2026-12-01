package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

/**
 * The callers on this Java instance that wait on pull holders: channel callers waiting for their item's outcome,
 * and callers waiting for a claim. Every 50 ms while any caller waits, one query finds which waited items are no
 * longer open and another which waited Sessions a live pull holder holds, and only those callers wake to make
 * their own check.
 */
final class HolderWaits implements AutoCloseable {
    private static final long TICK_MILLIS = 50;
    // A caller that no tick wakes still checks this often, in case a tick failed.
    private static final long SAFETY_NANOS = TimeUnit.SECONDS.toNanos(5);
    private static final Logger LOG = LoggerFactory.getLogger(HolderWaits.class);

    private final HarnessPlacementStore placements;
    private final Supplier<HarnessRequestStore> requests;
    private final Map<Signal, HarnessRequestStore.Key> items = new ConcurrentHashMap<>();
    private final Map<Signal, SessionKey> claims = new ConcurrentHashMap<>();
    private final ScheduledExecutorService ticks = Executors.newSingleThreadScheduledExecutor(runnable -> {
        Thread thread = new Thread(runnable, "managed-harness-holder-waits");
        thread.setDaemon(true);
        return thread;
    });

    HolderWaits(HarnessPlacementStore placements, Supplier<HarnessRequestStore> requests) {
        this.placements = placements;
        this.requests = requests;
        ticks.scheduleWithFixedDelay(this::tick, TICK_MILLIS, TICK_MILLIS, TimeUnit.MILLISECONDS);
    }

    /** A wait for the outcome of a queued item, until it is closed. */
    Signal item(String tenant, String requestId) {
        return register(items, new HarnessRequestStore.Key(tenant, requestId));
    }

    /** A wait for a live pull holder to hold the Session, until it is closed. */
    Signal claim(String tenant, String session) {
        return register(claims, new SessionKey(tenant, session));
    }

    /** A reply recorded on this instance wakes its caller here without waiting for a tick. */
    void answered(String tenant, String requestId) {
        var answered = new HarnessRequestStore.Key(tenant, requestId);
        items.forEach((signal, key) -> {
            if (key.equals(answered)) {
                signal.wake();
            }
        });
    }

    @Override
    public void close() {
        ticks.shutdownNow();
    }

    private void tick() {
        try {
            HarnessRequestStore store = requests.get();
            if (store != null && !items.isEmpty()) {
                Set<HarnessRequestStore.Key> open = store.findOpen(Set.copyOf(items.values()));
                items.forEach((signal, key) -> {
                    if (!open.contains(key)) {
                        signal.wake();
                    }
                });
            }
            if (!claims.isEmpty()) {
                Set<SessionKey> held = placements.findLivePullHeld(Set.copyOf(claims.values()));
                claims.forEach((signal, key) -> {
                    if (held.contains(key)) {
                        signal.wake();
                    }
                });
            }
        } catch (RuntimeException failure) {
            // Each caller still checks on its own, and fails there if the store does.
            LOG.debug("holder wait tick failed failure={}", failure.getMessage(), failure);
        }
    }

    private <K> Signal register(Map<Signal, K> registry, K key) {
        var signal = new Signal(registry);
        registry.put(signal, key);
        return signal;
    }

    /** One caller's wait; a wake that comes while the caller is checking ends its next wait at once. */
    static final class Signal implements AutoCloseable {
        private final Semaphore wakes = new Semaphore(0);
        private final Map<Signal, ?> registry;

        private Signal(Map<Signal, ?> registry) {
            this.registry = registry;
        }

        /** Waits for a wake, at most {@code nanos} and never longer than the safety interval. */
        void await(long nanos) throws InterruptedException {
            if (wakes.tryAcquire(Math.min(Math.max(nanos, 0), SAFETY_NANOS), TimeUnit.NANOSECONDS)) {
                wakes.drainPermits();
            }
        }

        private void wake() {
            wakes.release();
        }

        @Override
        public void close() {
            registry.remove(this);
        }
    }
}
