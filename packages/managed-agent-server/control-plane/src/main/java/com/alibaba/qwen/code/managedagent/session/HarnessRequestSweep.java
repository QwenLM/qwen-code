package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.repository.HarnessBootLeaseStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

/**
 * Deletes holder request items once their retention has passed. It runs whether or not work pull is enabled,
 * so the Session content an item carries leaves on time after the flag is turned off. It also deletes boot leases
 * that lapsed longer ago than any writer lease they bound.
 */
@Service
public class HarnessRequestSweep {
    private static final int BATCH = 100;
    private static final int MAX_BATCHES = 16;
    private final HarnessRequestStore requests;
    private final HarnessBootLeaseStore boots;

    public HarnessRequestSweep(HarnessRequestStore requests, HarnessBootLeaseStore boots) {
        this.requests = requests;
        this.boots = boots;
    }

    @Scheduled(scheduler = "managedAgentScheduler", fixedDelay = 60_000)
    public void sweep() {
        for (int batch = 0; batch < MAX_BATCHES; batch++) {
            if (requests.sweep(BATCH) < BATCH) {
                break;
            }
        }
        for (int batch = 0; batch < MAX_BATCHES; batch++) {
            if (boots.sweep(BATCH) < BATCH) {
                break;
            }
        }
    }
}
