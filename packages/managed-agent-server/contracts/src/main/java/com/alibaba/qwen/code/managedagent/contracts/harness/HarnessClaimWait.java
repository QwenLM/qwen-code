package com.alibaba.qwen.code.managedagent.contracts.harness;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;

import java.util.function.Supplier;

/**
 * Wait for a poller to claim the Session. It carries how long the Session's claim demand has been
 * recorded, from which the dispatcher bounds a Turn's wait.
 */
public final class HarnessClaimWait extends ManagedAgentException {
    public static final long CLAIM_WAIT_MILLIS = 2_000;
    private static final ThreadLocal<Boolean> AWAITING = new ThreadLocal<>();
    private final long demandAgeMillis;

    public HarnessClaimWait(long demandAgeMillis) {
        super(409, "harness_placement_released", "The Session waits for a Harness poller to claim it.");
        this.demandAgeMillis = demandAgeMillis;
    }

    public long demandAgeMillis() {
        return demandAgeMillis;
    }

    /** Marks a synchronous HTTP caller so the connector waits for a poller claim instead of failing immediately. */
    public static <T> T awaiting(Supplier<T> action) {
        Boolean previous = AWAITING.get();
        AWAITING.set(Boolean.TRUE);
        try {
            return action.get();
        } finally {
            if (previous == null) {
                AWAITING.remove();
            } else {
                AWAITING.set(previous);
            }
        }
    }

    public static boolean isAwaiting() {
        return Boolean.TRUE.equals(AWAITING.get());
    }
}
