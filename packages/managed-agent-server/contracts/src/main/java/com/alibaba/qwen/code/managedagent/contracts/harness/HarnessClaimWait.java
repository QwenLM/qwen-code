package com.alibaba.qwen.code.managedagent.contracts.harness;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;

/**
 * Pull-only mode's wait for a poller to claim the Session. It carries how long the Session's claim demand has been
 * recorded, from which the dispatcher bounds a Turn's wait.
 */
public final class HarnessClaimWait extends ManagedAgentException {
    private final long demandAgeMillis;

    public HarnessClaimWait(long demandAgeMillis) {
        super(409, "harness_placement_released", "The Session waits for a Harness poller to claim it.");
        this.demandAgeMillis = demandAgeMillis;
    }

    public long demandAgeMillis() {
        return demandAgeMillis;
    }
}
