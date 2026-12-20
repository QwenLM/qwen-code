package com.alibaba.qwen.code.managedagent.event;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.TaskScheduler;

import java.time.Duration;
import java.time.Instant;
import java.util.NavigableSet;
import java.util.TreeSet;
import java.util.concurrent.ScheduledFuture;
import java.util.function.BooleanSupplier;

/**
 * Decides when this replica runs a {@link MessageMaterializer} pass: as soon
 * as the replica commits Session events, when paced deltas it committed can
 * fall due, again after a pass that did work, and at least once per
 * {@link #FALLBACK} for events whose committing replica died before its own
 * pass. Passes are never closer together than the spacing, the fixed cadence
 * this replaces, so a busy replica scans no more often than it used to.
 *
 * <p>The trigger has no dependency of its own, so the committed-event
 * publisher can signal it although the materializer's store depends on that
 * publisher; {@link #start} hands it the pass once both exist.
 */
public final class MaterializePassTrigger {
    static final long FALLBACK = 1000;
    private static final Logger LOG = LoggerFactory.getLogger(
            MaterializePassTrigger.class);

    private final TaskScheduler scheduler;
    private final long spacing;
    private final long deltaDelay;
    // Due times of paced deltas, rounded up to the spacing, so the set stays
    // as small as the delay divided by the spacing.
    private final NavigableSet<Long> timed = new TreeSet<>();
    private BooleanSupplier pass;
    private boolean wanted;
    private boolean running;
    private boolean closed;
    private long lastPass;
    private long nextAt = Long.MAX_VALUE;
    private ScheduledFuture<?> next;
    // Names the one scheduled pass that may run. Cancelling cannot stop a
    // pass the scheduler already started, and that stale pass must not run
    // and schedule a second chain of passes beside its replacement.
    private long generation;

    public MaterializePassTrigger(TaskScheduler scheduler, Duration spacing,
            Duration deltaDelay) {
        this.scheduler = scheduler;
        this.spacing = Math.max(1, spacing.toMillis());
        this.deltaDelay = deltaDelay.toMillis();
        this.lastPass = now() - this.spacing;
    }

    /** Starts the passes with one right away; the handle stops them. */
    public synchronized AutoCloseable start(BooleanSupplier materialize) {
        pass = materialize;
        wanted = true;
        reschedule();
        return this::close;
    }

    /**
     * Called after Session events commit on this replica. A paced delta
     * batch falls due at most the delta delay after its commit, which is no
     * later than now plus the delay, so a pass at that time covers it.
     */
    public synchronized void committed() {
        wanted = true;
        long now = now();
        if (deltaDelay > 0 && deltaDelay <= Long.MAX_VALUE - spacing - now) {
            long due = now + deltaDelay;
            timed.add(due + Math.floorMod(-due, spacing));
        }
        reschedule();
    }

    private void run(long scheduled) {
        BooleanSupplier current;
        synchronized (this) {
            if (closed || scheduled != generation) {
                return;
            }
            next = null;
            nextAt = Long.MAX_VALUE;
            running = true;
            wanted = false;
            timed.headSet(now(), true).clear();
            current = pass;
        }
        boolean again = false;
        try {
            again = current.getAsBoolean();
        } catch (RuntimeException failure) {
            LOG.warn("Message materialization pass failed", failure);
        } finally {
            synchronized (this) {
                running = false;
                lastPass = now();
                wanted |= again;
                reschedule();
            }
        }
    }

    // Holds the monitor. A pass in progress reschedules when it ends.
    private void reschedule() {
        if (pass == null || running || closed) {
            return;
        }
        long wantedAt = wanted ? Long.MIN_VALUE
                : timed.isEmpty() ? Long.MAX_VALUE : timed.first();
        long at = Math.max(lastPass + spacing,
                Math.min(wantedAt, lastPass + FALLBACK));
        if (at >= nextAt) {
            return;
        }
        if (next != null) {
            next.cancel(false);
        }
        long current = ++generation;
        try {
            next = scheduler.schedule(() -> run(current),
                    Instant.ofEpochMilli(at));
            nextAt = at;
        } catch (RuntimeException rejected) {
            // Only a scheduler shutting down refuses work; nothing to run.
            next = null;
            nextAt = Long.MAX_VALUE;
            LOG.debug("Message materialization pass not scheduled", rejected);
        }
    }

    private synchronized void close() {
        closed = true;
        if (next != null) {
            next.cancel(false);
            next = null;
        }
    }

    private long now() {
        return scheduler.getClock().millis();
    }
}
