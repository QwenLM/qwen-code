package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.apache.commons.lang3.StringUtils;

import java.time.Duration;
import java.util.Objects;
import java.util.concurrent.TimeUnit;

/**
 * Micrometer-backed implementation of {@link ManagedMetrics} emitting low-cardinality histograms
 * and counters for Managed Agent control-plane and Runtime Broker operations.
 */
final class MicrometerManagedMetrics implements ManagedMetrics {
    static final String TURN_CLAIM_WAIT = "managed.turn.claim.wait";
    static final String HARNESS_EXCHANGE_QUEUE_WAIT = "managed.harness.exchange.queue.wait";
    static final String HARNESS_EXCHANGE_EXECUTION = "managed.harness.exchange.execution";
    static final String TURN_DISPATCH_RETRIES = "managed.turn.dispatch.retries";
    static final String RUNTIME_PROVISION_DURATION = "managed.runtime.provision.duration";
    static final String TURN_RECOVERY = "managed.turn.recovery";

    private static final Duration[] CLAIM_WAIT_BUCKETS = {
        Duration.ofMillis(10),
        Duration.ofMillis(50),
        Duration.ofMillis(100),
        Duration.ofMillis(250),
        Duration.ofMillis(500),
        Duration.ofSeconds(1),
        Duration.ofMillis(2500),
        Duration.ofSeconds(5),
        Duration.ofSeconds(10),
        Duration.ofSeconds(30)
    };

    private static final Duration[] QUEUE_WAIT_BUCKETS = {
        Duration.ofMillis(5),
        Duration.ofMillis(25),
        Duration.ofMillis(100),
        Duration.ofMillis(250),
        Duration.ofMillis(500),
        Duration.ofSeconds(1),
        Duration.ofMillis(2500),
        Duration.ofSeconds(5),
        Duration.ofSeconds(10),
        Duration.ofSeconds(30)
    };

    private static final Duration[] EXECUTION_BUCKETS = {
        Duration.ofMillis(10),
        Duration.ofMillis(50),
        Duration.ofMillis(100),
        Duration.ofMillis(250),
        Duration.ofMillis(500),
        Duration.ofSeconds(1),
        Duration.ofMillis(2500),
        Duration.ofSeconds(5),
        Duration.ofSeconds(10),
        Duration.ofSeconds(30),
        Duration.ofSeconds(60)
    };

    private static final Duration[] PROVISION_BUCKETS = {
        Duration.ofMillis(50),
        Duration.ofMillis(100),
        Duration.ofMillis(250),
        Duration.ofMillis(500),
        Duration.ofSeconds(1),
        Duration.ofMillis(2500),
        Duration.ofSeconds(5),
        Duration.ofSeconds(10),
        Duration.ofSeconds(30),
        Duration.ofSeconds(60)
    };

    private final MeterRegistry registry;

    MicrometerManagedMetrics(MeterRegistry registry) {
        this.registry = Objects.requireNonNull(registry, "MeterRegistry is required");
    }

    @Override
    public void recordTurnClaimWait(String outcome, long durationNanos) {
        Timer.builder(TURN_CLAIM_WAIT)
                .description("Time spent waiting for a Hosted Harness poller to claim a Session")
                .serviceLevelObjectives(CLAIM_WAIT_BUCKETS)
                .tag("outcome", normalize(outcome))
                .register(registry)
                .record(Math.max(0L, durationNanos), TimeUnit.NANOSECONDS);
    }

    @Override
    public void recordHarnessExchangeQueueWait(String route, String outcome, long durationNanos) {
        Timer.builder(HARNESS_EXCHANGE_QUEUE_WAIT)
                .description("Time a relayed Hosted Harness exchange spent queued before delivery")
                .serviceLevelObjectives(QUEUE_WAIT_BUCKETS)
                .tag("route", normalize(route))
                .tag("outcome", normalize(outcome))
                .register(registry)
                .record(Math.max(0L, durationNanos), TimeUnit.NANOSECONDS);
    }

    @Override
    public void recordHarnessExchangeExecution(String route, String outcome, long durationNanos) {
        Timer.builder(HARNESS_EXCHANGE_EXECUTION)
                .description("Time a relayed Hosted Harness exchange spent executing after delivery")
                .serviceLevelObjectives(EXECUTION_BUCKETS)
                .tag("route", normalize(route))
                .tag("outcome", normalize(outcome))
                .register(registry)
                .record(Math.max(0L, durationNanos), TimeUnit.NANOSECONDS);
    }

    @Override
    public void recordDispatchRetry(String reason) {
        Counter.builder(TURN_DISPATCH_RETRIES)
                .description("Managed Turn dispatch retries and outage deferrals scheduled")
                .tag("reason", normalize(reason))
                .register(registry)
                .increment();
    }

    @Override
    public void recordRuntimeProvision(String provisionerKind, String outcome, long durationNanos) {
        Timer.builder(RUNTIME_PROVISION_DURATION)
                .description("Duration of Runtime Broker binding provisioning")
                .serviceLevelObjectives(PROVISION_BUCKETS)
                .tag("provisioner_kind", normalize(provisionerKind))
                .tag("outcome", normalize(outcome))
                .register(registry)
                .record(Math.max(0L, durationNanos), TimeUnit.NANOSECONDS);
    }

    @Override
    public void recordRecovery(String kind, String outcome) {
        Counter.builder(TURN_RECOVERY)
                .description("Managed Turn wake, takeover, and parked-runtime recovery outcomes")
                .tag("kind", normalize(kind))
                .tag("outcome", normalize(outcome))
                .register(registry)
                .increment();
    }

    private static String normalize(String value) {
        return StringUtils.isBlank(value) ? "unknown" : value.trim();
    }
}
