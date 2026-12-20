package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.DemandBacklog;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.TimeGauge;
import io.micrometer.core.instrument.binder.MeterBinder;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.concurrent.TimeUnit;

/** Claim demand to scale a pull deployment on. Database-wide, so every Java instance reports the same values. */
final class HarnessClaimDemandGauges implements MeterBinder {
    private static final Logger LOG = LoggerFactory.getLogger(HarnessClaimDemandGauges.class);
    private static final long CACHE_NANOS = TimeUnit.SECONDS.toNanos(5);
    private final HarnessPlacementStore placements;
    private DemandBacklog backlog;
    private boolean sampled;
    private long readAt;

    HarnessClaimDemandGauges(HarnessPlacementStore placements) {
        this.placements = placements;
    }

    @Override
    public void bindTo(MeterRegistry registry) {
        Gauge.builder("managed.harness.claim.demand", this, HarnessClaimDemandGauges::demandCount)
                .description("Sessions waiting for a Harness poller to claim them")
                .register(registry);
        TimeGauge.builder("managed.harness.claim.oldest_age", this, TimeUnit.MILLISECONDS,
                        HarnessClaimDemandGauges::oldestAgeMillis)
                .description("Age of the oldest Session waiting for a claim, in database time")
                .register(registry);
    }

    private double demandCount() {
        DemandBacklog current = backlog();
        return current == null ? Double.NaN : current.count();
    }

    private double oldestAgeMillis() {
        DemandBacklog current = backlog();
        return current == null ? Double.NaN : current.oldestAgeMillis();
    }

    /**
     * One query serves both gauges and every registry for 5 s. A failed read caches null (reported as NaN)
     * and backs off for the same window from completion, avoiding repeat hits on a failing database or
     * reporting stale demand values.
     */
    synchronized DemandBacklog backlog() {
        long now = System.nanoTime();
        if (!sampled || now - readAt >= CACHE_NANOS) {
            try {
                backlog = placements.demandBacklog();
            } catch (RuntimeException failure) {
                LOG.warn("Failed to read Harness claim demand backlog: {}", failure.getMessage(), failure);
                backlog = null;
            }
            sampled = true;
            readAt = System.nanoTime();
        }
        return backlog;
    }
}
