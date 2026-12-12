package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import io.micrometer.core.instrument.binder.MeterBinder;

import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.ToLongFunction;

/**
 * Exports Action parking lifecycle counters/timers and pull-mode Hosted Harness suspension deltas to Micrometer.
 * Each Java instance records only the events and acknowledged poll deltas it handles, so multi-replica deployments
 * aggregate these meters with {@code sum}.
 */
final class MicrometerActionParkingMetrics implements ActionParkingMetrics, MeterBinder {
    private static final int MAX_TRACKED_TURNS = 4_096;
    private static final long TURN_TTL_MS = TimeUnit.HOURS.toMillis(24);
    private static final long UNPARK_TTL_MS = TimeUnit.MINUTES.toMillis(10);

    private record TurnKey(String tenantId, String sessionId, String turnId) {
    }

    private record ParkMark(long parkedAtMs, long parkedUntilMs) {
    }

    private record UnparkMark(String reason, long unparkedAtMs) {
    }

    private final AtomicReference<MeterRegistry> registry = new AtomicReference<>();
    private final ConcurrentHashMap<TurnKey, ParkMark> activeParks = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<TurnKey, UnparkMark> pendingUnparks = new ConcurrentHashMap<>();

    @Override
    public void bindTo(MeterRegistry meterRegistry) {
        registry.set(meterRegistry);
        Counter.builder("managed.action_park.parks")
                .description("Turns parked for a pending approval or question Action")
                .register(meterRegistry);
        Counter.builder("managed.harness.suspension.clean")
                .description("Clean Hosted Harness idle suspensions and Action parks reported over work poll")
                .register(meterRegistry);
        Counter.builder("managed.harness.suspension.reverted")
                .description("Reverted Hosted Harness suspension attempts reported over work poll")
                .register(meterRegistry);
        Counter.builder("managed.harness.suspension.eligibility_failures")
                .description("Hosted Harness suspension eligibility check failures reported over work poll")
                .register(meterRegistry);
        Counter.builder("managed.harness.suspension.blocked_teardowns")
                .description("Hosted Harness suspension teardown blocks reported over work poll")
                .register(meterRegistry);
        Counter.builder("managed.harness.suspension.reconciled_gates")
                .description("Hosted Harness suspension gates reconciled after teardown failure")
                .register(meterRegistry);
        Counter.builder("managed.harness.suspension.open_busy_refusals")
                .description("Hosted Harness cold-open admission refusals due to slot saturation")
                .register(meterRegistry);
        Counter.builder("managed.harness.cold_opens")
                .description("Hosted Harness cold-open Session loads reported over work poll")
                .register(meterRegistry);
        Timer.builder("managed.action_park.reopen.cold_open_store")
                .description("Cold-open journal restore duration for resumed approval Turns")
                .register(meterRegistry);
        Timer.builder("managed.action_park.reopen.cold_open_total")
                .description("Total cold-open route duration for resumed approval Turns")
                .register(meterRegistry);
        Timer.builder("managed.action_park.reopen.recovery_driver_start")
                .description("Latency from decision observation to tool execution start in the recovery driver")
                .register(meterRegistry);
    }

    @Override
    public void recordParkSucceeded(String tenantId, String sessionId, String turnId,
            long parkedAtMs, long parkedUntilMs) {
        TurnKey key = new TurnKey(tenantId, sessionId, turnId);
        evictExpired(activeParks, parkedAtMs - TURN_TTL_MS, ParkMark::parkedAtMs);
        activeParks.put(key, new ParkMark(parkedAtMs, parkedUntilMs));
        pendingUnparks.remove(key);
        MeterRegistry target = registry.get();
        if (target != null) {
            target.counter("managed.action_park.parks").increment();
        }
    }

    @Override
    public void recordParkCasRefused(String reason) {
        MeterRegistry target = registry.get();
        if (target != null) {
            target.counter("managed.action_park.cas_refusals", "reason", safeTag(reason)).increment();
        }
    }

    @Override
    public void recordUnparked(String tenantId, String sessionId, String turnId,
            String reason, long parkedDurationMs, long unparkedAtMs) {
        String tag = safeTag(reason);
        TurnKey key = new TurnKey(tenantId, sessionId, turnId);
        activeParks.remove(key);
        evictExpired(pendingUnparks, unparkedAtMs - UNPARK_TTL_MS, UnparkMark::unparkedAtMs);
        pendingUnparks.put(key, new UnparkMark(tag, unparkedAtMs));
        MeterRegistry target = registry.get();
        if (target != null) {
            target.counter("managed.action_park.unparks", "reason", tag).increment();
            target.timer("managed.action_park.duration", "reason", tag)
                    .record(Math.max(0L, parkedDurationMs), TimeUnit.MILLISECONDS);
        }
    }

    @Override
    public void recordTurnClaimed(String tenantId, String sessionId, String turnId,
            long claimedAtMs, Long retryAfterMs) {
        TurnKey key = new TurnKey(tenantId, sessionId, turnId);
        UnparkMark unparked = pendingUnparks.remove(key);
        ParkMark expiredPark = activeParks.remove(key);
        MeterRegistry target = registry.get();
        if (target == null) {
            return;
        }
        if (unparked != null) {
            long waitMs = Math.max(0L, claimedAtMs - unparked.unparkedAtMs());
            target.timer("managed.action_park.reopen.dispatch_sweep", "reason", unparked.reason())
                    .record(waitMs, TimeUnit.MILLISECONDS);
        } else if (expiredPark != null && retryAfterMs != null
                && retryAfterMs == expiredPark.parkedUntilMs()
                && claimedAtMs >= expiredPark.parkedUntilMs()) {
            long durationMs = Math.max(0L, claimedAtMs - expiredPark.parkedAtMs());
            long sweepMs = Math.max(0L, claimedAtMs - expiredPark.parkedUntilMs());
            target.counter("managed.action_park.unparks", "reason", "expiry").increment();
            target.timer("managed.action_park.duration", "reason", "expiry")
                    .record(durationMs, TimeUnit.MILLISECONDS);
            target.timer("managed.action_park.reopen.dispatch_sweep", "reason", "expiry")
                    .record(sweepMs, TimeUnit.MILLISECONDS);
        }
    }

    @Override
    public void recordHarnessSuspension(HarnessSuspensionDelta delta) {
        if (delta == null) {
            return;
        }
        MeterRegistry target = registry.get();
        if (target == null) {
            return;
        }
        incrementIfPositive(target, "managed.harness.suspension.clean", delta.cleanSuspensions());
        incrementIfPositive(target, "managed.harness.suspension.reverted", delta.revertedAttempts());
        incrementIfPositive(target, "managed.harness.suspension.eligibility_failures", delta.eligibilityFailures());
        incrementIfPositive(target, "managed.harness.suspension.blocked_teardowns", delta.blockedTeardowns());
        incrementIfPositive(target, "managed.harness.suspension.reconciled_gates", delta.reconciledGates());
        incrementIfPositive(target, "managed.harness.suspension.open_busy_refusals", delta.openBusyRefusals());
        incrementIfPositive(target, "managed.harness.cold_opens", delta.coldOpens());
        for (var entry : delta.parkRefusals().entrySet()) {
            long count = entry.getValue();
            if (count > 0) {
                target.counter("managed.harness.action_park.refusals", "reason", safeTag(entry.getKey()))
                        .increment(count);
            }
        }
        recordSamples(target, "managed.action_park.reopen.cold_open_store",
                delta.approvalColdOpenStoreSamplesMs());
        recordSamples(target, "managed.action_park.reopen.cold_open_total",
                delta.approvalColdOpenTotalSamplesMs());
        recordSamples(target, "managed.action_park.reopen.recovery_driver_start",
                delta.approvalRecoveryStartSamplesMs());
    }

    private static void incrementIfPositive(MeterRegistry target, String name, long delta) {
        if (delta > 0) {
            target.counter(name).increment(delta);
        }
    }

    private static void recordSamples(MeterRegistry target, String name, List<Long> samplesMs) {
        if (samplesMs.isEmpty()) {
            return;
        }
        Timer timer = target.timer(name);
        for (Long sample : samplesMs) {
            if (sample != null && sample >= 0) {
                timer.record(sample, TimeUnit.MILLISECONDS);
            }
        }
    }

    private static <K, V> void evictExpired(ConcurrentHashMap<K, V> map,
            long cutoffMs, ToLongFunction<V> timestamp) {
        if (map.size() < MAX_TRACKED_TURNS) {
            return;
        }
        map.entrySet().removeIf(entry -> timestamp.applyAsLong(entry.getValue()) < cutoffMs);
        if (map.size() >= MAX_TRACKED_TURNS) {
            var iterator = map.keySet().iterator();
            int drop = Math.max(1, MAX_TRACKED_TURNS / 8);
            while (iterator.hasNext() && drop-- > 0) {
                iterator.next();
                iterator.remove();
            }
        }
    }

    private static String safeTag(String value) {
        return value == null || value.isBlank() ? "unknown" : value;
    }
}
