package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerNodeService;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerRelayService;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Duration;

/** Periodic sweep marking silent Personal NAT Workers offline and expiring stale relay state. */
@Component
public class PersonalWorkerScheduler {
    private static final long SETTLED_RETENTION_MILLIS = Duration.ofMinutes(15).toMillis();
    private static final int DELETE_BATCH_LIMIT = 200;

    private final PersonalWorkerNodeService nodeService;
    private final PersonalWorkerRelayService relayService;

    public PersonalWorkerScheduler(
            PersonalWorkerNodeService nodeService, PersonalWorkerRelayService relayService) {
        this.nodeService = nodeService;
        this.relayService = relayService;
    }

    @Scheduled(fixedDelayString = "15000")
    public void sweep() {
        if (!nodeService.enabled()) {
            return;
        }
        nodeService.sweepStaleState();
        relayService.sweepExpiredAndSettled(SETTLED_RETENTION_MILLIS, DELETE_BATCH_LIMIT);
    }
}
