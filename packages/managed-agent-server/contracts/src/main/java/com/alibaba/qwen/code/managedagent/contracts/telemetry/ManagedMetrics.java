package com.alibaba.qwen.code.managedagent.contracts.telemetry;

/**
 * Zero-dependency operational metrics SPI consumed across Managed Agent modules without coupling
 * contracts, control-plane, adapters, or runtime-broker to Micrometer or Spring.
 *
 * <p>All tag values passed to these methods must be bounded, low-cardinality labels — never
 * session, turn, tenant, operation, or binding identifiers.
 */
public interface ManagedMetrics {
    ManagedMetrics NOOP = new ManagedMetrics() {};

    default void recordTurnClaimWait(String outcome, long durationNanos) {
    }

    default void recordHarnessExchangeQueueWait(String route, String outcome, long durationNanos) {
    }

    default void recordHarnessExchangeExecution(String route, String outcome, long durationNanos) {
    }

    default void recordDispatchRetry(String reason) {
    }

    default void recordRuntimeProvision(String provisionerKind, String outcome, long durationNanos) {
    }

    default void recordRecovery(String kind, String outcome) {
    }
}
