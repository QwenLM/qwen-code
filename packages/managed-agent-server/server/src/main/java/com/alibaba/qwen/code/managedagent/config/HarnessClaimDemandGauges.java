package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.DemandBacklog;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.TimeGauge;
import io.micrometer.core.instrument.binder.MeterBinder;

import java.util.concurrent.TimeUnit;

/** Claim demand to scale a pull deployment on. Database-wide, so every Java instance reports the same values. */
final class HarnessClaimDemandGauges implements MeterBinder {
    private static final long CACHE_NANOS = TimeUnit.SECONDS.toNanos(5);
    private final HarnessPlacementStore placements;
    private DemandBacklog backlog;
    private long readAt;

    HarnessClaimDemandGauges(HarnessPlacementStore placements) {
        this.placements = placements;
    }

    @Override
    public void bindTo(MeterRegistry registry) {
        Gauge.builder("managed.harness.claim.demand", this, gauges -> gauges.backlog().count())
                .description("Sessions waiting for a Harness poller to claim them")
                .register(registry);
        TimeGauge.builder("managed.harness.claim.oldest_age", this, TimeUnit.MILLISECONDS,
                        gauges -> gauges.backlog().oldestAgeMillis())
                .description("Age of the oldest Session waiting for a claim, in database time")
                .register(registry);
    }

    /** One query serves both gauges and every registry for 5 s. */
    synchronized DemandBacklog backlog() {
        long now = System.nanoTime();
        if (backlog == null || now - readAt >= CACHE_NANOS) {
            backlog = placements.demandBacklog();
            readAt = now;
        }
        return backlog;
    }
}
