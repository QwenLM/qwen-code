package com.alibaba.qwen.code.managedagent.contracts.telemetry;

/**
 * Thread-scoped collector aggregating real observed Turn dispatch phase timings across
 * {@code control-plane} and {@code adapters} without altering connector constructors or
 * OTel/Micrometer behavior.
 */
public final class TurnPhaseTimingCollector {
    private static final ThreadLocal<TurnPhaseTimingCollector> CURRENT = new ThreadLocal<>();

    private Long claimWaitMs;
    private Long harnessQueueWaitMs;
    private Long harnessExecutionMs;
    private Long environmentProvisionMs;
    private Integer dispatchAttempts;

    private TurnPhaseTimingCollector() {
    }

    public static Scope open() {
        TurnPhaseTimingCollector previous = CURRENT.get();
        TurnPhaseTimingCollector active = new TurnPhaseTimingCollector();
        CURRENT.set(active);
        return new Scope(active, previous);
    }

    public static void recordClaimWaitMs(long millis) {
        if (millis < 0L) {
            return;
        }
        TurnPhaseTimingCollector active = CURRENT.get();
        if (active != null) {
            active.claimWaitMs = saturatedAdd(active.claimWaitMs, millis);
        }
    }

    public static void recordHarnessExchange(Long queueWaitMs, Long executionMs) {
        TurnPhaseTimingCollector active = CURRENT.get();
        if (active == null) {
            return;
        }
        if (queueWaitMs != null && queueWaitMs >= 0L) {
            active.harnessQueueWaitMs = saturatedAdd(active.harnessQueueWaitMs, queueWaitMs);
        }
        if (executionMs != null && executionMs >= 0L) {
            active.harnessExecutionMs = saturatedAdd(active.harnessExecutionMs, executionMs);
        }
    }

    public static void recordEnvironmentProvisionMs(long millis) {
        if (millis < 0L) {
            return;
        }
        TurnPhaseTimingCollector active = CURRENT.get();
        if (active != null) {
            active.environmentProvisionMs = saturatedAdd(active.environmentProvisionMs, millis);
        }
    }

    public static void recordDispatchAttempts(int attempts) {
        if (attempts < 0) {
            return;
        }
        TurnPhaseTimingCollector active = CURRENT.get();
        if (active != null) {
            active.dispatchAttempts = active.dispatchAttempts == null
                    ? attempts
                    : Math.max(active.dispatchAttempts, attempts);
        }
    }

    TurnPhaseTimings snapshot() {
        return new TurnPhaseTimings(
                claimWaitMs,
                harnessQueueWaitMs,
                harnessExecutionMs,
                environmentProvisionMs,
                dispatchAttempts);
    }

    private static long saturatedAdd(Long current, long delta) {
        if (current == null) {
            return delta;
        }
        long sum = current + delta;
        return sum < 0L ? Long.MAX_VALUE : sum;
    }

    public static final class Scope implements AutoCloseable {
        private final TurnPhaseTimingCollector collector;
        private final TurnPhaseTimingCollector previous;
        private boolean closed;

        private Scope(TurnPhaseTimingCollector collector, TurnPhaseTimingCollector previous) {
            this.collector = collector;
            this.previous = previous;
        }

        public TurnPhaseTimings snapshot() {
            return collector.snapshot();
        }

        @Override
        public void close() {
            if (closed) {
                return;
            }
            closed = true;
            if (previous == null) {
                CURRENT.remove();
            } else {
                CURRENT.set(previous);
            }
        }
    }
}
