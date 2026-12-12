package com.alibaba.qwen.code.managedagent.contracts.telemetry;

import java.util.List;
import java.util.Map;

/**
 * Optional observability sink for Action parking lifecycle events and pull-mode Hosted Harness suspension reports.
 * Control-plane and persistence modules depend only on this contract so Micrometer remains optional in {@code server}.
 * Implementations must be non-throwing; callers also isolate runtime exceptions so telemetry cannot disrupt commits.
 */
public interface ActionParkingMetrics {
    ActionParkingMetrics NOOP = new ActionParkingMetrics() {
    };

    record HarnessSuspensionDelta(
            long cleanSuspensions,
            long revertedAttempts,
            long eligibilityFailures,
            long blockedTeardowns,
            long reconciledGates,
            long openBusyRefusals,
            long coldOpens,
            Map<String, Long> parkRefusals,
            List<Long> approvalColdOpenStoreSamplesMs,
            List<Long> approvalColdOpenTotalSamplesMs,
            List<Long> approvalRecoveryStartSamplesMs) {
        public HarnessSuspensionDelta {
            parkRefusals = parkRefusals == null ? Map.of() : Map.copyOf(parkRefusals);
            approvalColdOpenStoreSamplesMs = approvalColdOpenStoreSamplesMs == null
                    ? List.of() : List.copyOf(approvalColdOpenStoreSamplesMs);
            approvalColdOpenTotalSamplesMs = approvalColdOpenTotalSamplesMs == null
                    ? List.of() : List.copyOf(approvalColdOpenTotalSamplesMs);
            approvalRecoveryStartSamplesMs = approvalRecoveryStartSamplesMs == null
                    ? List.of() : List.copyOf(approvalRecoveryStartSamplesMs);
        }
    }

    default void recordParkSucceeded(String tenantId, String sessionId, String turnId,
            long parkedAtMs, long parkedUntilMs) {
    }

    default void recordParkCasRefused(String reason) {
    }

    default void recordUnparked(String tenantId, String sessionId, String turnId,
            String reason, long parkedDurationMs, long unparkedAtMs) {
    }

    default void recordTurnClaimed(String tenantId, String sessionId, String turnId,
            long claimedAtMs, Long retryAfterMs) {
    }

    default void recordHarnessSuspension(HarnessSuspensionDelta delta) {
    }
}
