package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;

import java.lang.System.Logger;
import java.lang.System.Logger.Level;
import java.math.BigInteger;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.TimeUnit;

/**
 * Tracks real broker-side phase durations ({@code runtimeWaitMs}, {@code brokerDispatchMs},
 * {@code deliveryMs}) per execution call and persists them best-effort without affecting
 * execution control flow or tool measurement protocols.
 */
final class RuntimeExecutionPhaseTimings {
    private static final Logger LOG = System.getLogger(RuntimeExecutionPhaseTimings.class.getName());

    private final ConcurrentMap<String, Long> waitStartNanos = new ConcurrentHashMap<>();

    void markWaitStart(String executionCallId) {
        if (executionCallId != null) {
            waitStartNanos.putIfAbsent(executionCallId, System.nanoTime());
        }
    }

    Long consumeRuntimeWaitMs(String executionCallId) {
        if (executionCallId == null) {
            return null;
        }
        Long started = waitStartNanos.remove(executionCallId);
        return started == null ? null : toMillis(System.nanoTime() - started);
    }

    void clear(String executionCallId) {
        if (executionCallId != null) {
            waitStartNanos.remove(executionCallId);
        }
    }

    static long toMillis(long nanos) {
        return TimeUnit.NANOSECONDS.toMillis(Math.max(0L, nanos));
    }

    static Long computeBrokerDispatchMs(long invokeRoundTripMs,
            Map<String, Object> result, Long asyncInitialRpcMs) {
        Long workerExecutionMs = extractWorkerExecutionMs(result);
        if (workerExecutionMs != null) {
            return Math.max(0L, invokeRoundTripMs - workerExecutionMs);
        }
        if (asyncInitialRpcMs != null && asyncInitialRpcMs >= 0L) {
            return asyncInitialRpcMs;
        }
        return null;
    }

    static Long extractWorkerExecutionMs(Map<String, Object> result) {
        if (result == null) {
            return null;
        }
        Object diagnosticsObj = result.get(RuntimeToolMeasurements.FIELD);
        if (!(diagnosticsObj instanceof Map<?, ?> diagnostics)) {
            return null;
        }
        Object measurementsObj = diagnostics.get("measurements");
        if (!(measurementsObj instanceof Map<?, ?> measurements)) {
            return null;
        }
        Object rawDuration = measurements.get("executionDurationMs");
        if (rawDuration instanceof Long || rawDuration instanceof Integer
                || rawDuration instanceof Short || rawDuration instanceof Byte) {
            long value = ((Number) rawDuration).longValue();
            return value >= 0L ? value : null;
        }
        if (rawDuration instanceof BigInteger big) {
            if (big.signum() < 0 || big.compareTo(BigInteger.valueOf(Long.MAX_VALUE)) > 0) {
                return null;
            }
            return big.longValue();
        }
        if (rawDuration instanceof String text && !text.isBlank()) {
            try {
                long value = Long.parseLong(text.trim());
                return value >= 0L ? value : null;
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        return null;
    }

    static void recordBestEffort(ToolExecutionRepository repository,
            String executionCallId, ToolPhaseTimings timings) {
        if (repository == null || executionCallId == null || timings == null || timings.isEmpty()) {
            return;
        }
        try {
            repository.mergePhaseTimings(executionCallId, timings);
        } catch (RuntimeException error) {
            LOG.log(Level.DEBUG,
                    "Best-effort Tool phase timings write skipped executionCallId=" + executionCallId,
                    error);
        }
    }
}
