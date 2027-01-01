package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.HashSet;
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
 * and callers waiting for a claim. Every 10 ms while any caller waits, one query finds which waited items are no
 * longer open and another which waited Sessions a live pull holder holds, and only those callers wake to make
 * their own check. Periodically, a batched ownership check also wakes Session-item waiters whose holder is no longer
 * live, so a dead holder's pending or delivered item does not sit until its full reply deadline. A check that finds
 * a Session item open and its holder live spares that caller its own safety check.
 */
final class HolderWaits implements AutoCloseable {
    // A reply or claim recorded on another instance reaches its caller only through this tick, and the tick reads
    // nothing while no caller waits.
    private static final long TICK_MILLIS = 10;
    private static final long LIVENESS_NANOS = TimeUnit.MILLISECONDS.toNanos(500);
    // A caller that no tick wakes or checks still checks this often, in case ticks fail.
    private static final long SAFETY_NANOS = TimeUnit.SECONDS.toNanos(5);
    private static final Logger LOG = LoggerFactory.getLogger(HolderWaits.class);

    private record Item(HarnessRequestStore.Key key, SessionKey session) {
    }

    private final HarnessPlacementStore placements;
    private final Supplier<HarnessRequestStore> requests;
    private final Map<Signal, Item> items = new ConcurrentHashMap<>();
    private final Map<Signal, SessionKey> claims = new ConcurrentHashMap<>();
    private long lastLivenessCheck = System.nanoTime();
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

    /** A wait for the outcome of a Session-free queued item, until it is closed. */
    Signal item(String tenant, String requestId) {
        return register(items, new Item(new HarnessRequestStore.Key(tenant, requestId), null));
    }

    /** A wait for the outcome of a Session's queued or delivered item, until it is closed or its holder dies. */
    Signal item(String tenant, String requestId, String sessionId) {
        return register(items, new Item(new HarnessRequestStore.Key(tenant, requestId),
                new SessionKey(tenant, sessionId)));
    }

    /** A wait for a live pull holder to hold the Session, until it is closed. */
    Signal claim(String tenant, String session) {
        return register(claims, new SessionKey(tenant, session));
    }

    /** A reply recorded on this instance wakes its caller here without waiting for a tick. */
    void answered(String tenant, String requestId) {
        var answered = new HarnessRequestStore.Key(tenant, requestId);
        items.forEach((signal, item) -> {
            if (item.key().equals(answered)) {
                signal.wake();
            }
        });
    }

    @Override
    public void close() {
        ticks.shutdownNow();
    }

    private void tick() {
        long started = System.nanoTime();
        try {
            HarnessRequestStore store = requests.get();
            if (store != null && !items.isEmpty()) {
                Set<HarnessRequestStore.Key> keys = new HashSet<>(items.size());
                items.values().forEach(item -> keys.add(item.key()));
                if (!keys.isEmpty()) {
                    Set<HarnessRequestStore.Key> open = store.findOpen(keys);
                    Set<SessionKey> openSessions = null;
                    boolean checkLiveness = System.nanoTime() - lastLivenessCheck >= LIVENESS_NANOS;
                    for (var entry : items.entrySet()) {
                        Item item = entry.getValue();
                        if (!keys.contains(item.key())) {
                            continue;
                        }
                        if (!open.contains(item.key())) {
                            entry.getKey().wake();
                        } else if (checkLiveness && item.session() != null) {
                            if (openSessions == null) {
                                openSessions = new HashSet<>();
                            }
                            openSessions.add(item.session());
                        }
                    }
                    if (openSessions != null) {
                        Set<SessionKey> live = placements.findLivePullHeld(openSessions);
                        lastLivenessCheck = System.nanoTime();
                        for (var entry : items.entrySet()) {
                            Item item = entry.getValue();
                            if (item.session() != null && openSessions.contains(item.session())
                                    && open.contains(item.key())) {
                                if (live.contains(item.session())) {
                                    entry.getKey().checked = started;
                                } else {
                                    entry.getKey().wake();
                                }
                            }
                        }
                    }
                }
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
        // When the last tick that found this caller's Session item open and its holder live started.
        private volatile long checked = System.nanoTime();

        private Signal(Map<Signal, ?> registry) {
            this.registry = registry;
        }

        /**
         * Waits for a wake, at most {@code nanos}; true if woken. It returns for the caller's own check after each
         * safety interval, unless a tick that started within that interval checked the caller's item.
         */
        boolean await(long nanos) throws InterruptedException {
            long end = System.nanoTime() + Math.max(nanos, 0);
            while (true) {
                long start = System.nanoTime();
                if (wakes.tryAcquire(Math.min(Math.max(end - start, 0), SAFETY_NANOS), TimeUnit.NANOSECONDS)) {
                    wakes.drainPermits();
                    return true;
                }
                if (end - System.nanoTime() <= 0 || checked - start <= 0) {
                    return false;
                }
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
