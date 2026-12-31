package com.alibaba.qwen.code.managedagent.contracts.ops;

import java.util.List;
import java.util.Map;

/** Domain records for internal platform fleet operations (/internal/managed-ops/v1/*). */
public final class ManagedOpsModels {
    public static final String ACTION_HARNESS_DRAIN = "HARNESS_DRAIN";
    public static final String ACTION_TENANT_THROTTLE = "TENANT_THROTTLE";
    public static final String SCOPE_HARNESS = "HARNESS";
    public static final String SCOPE_TENANT = "TENANT";
    public static final String OUTCOME_APPLIED = "APPLIED";

    private ManagedOpsModels() {
    }

    public record ClusterStoreSummary(
            long capturedAtMs,
            long activeSessions,
            long activeTurns,
            long activeRuntimes,
            long activeAcpConnections,
            long drainingHarnesses,
            long activeTenantThrottles,
            long recoveryAttentionCount,
            long pendingOperations,
            long expiredLeaseOperations,
            long deadLetterDeliveries) {
    }

    public record HarnessBootSummary(
            String instanceId,
            String bootId,
            long leaseEpoch,
            long leaseUntilMs,
            long leaseRemainingSeconds,
            boolean leaseAlive,
            boolean draining,
            String drainReason,
            Long drainUpdatedAtMs,
            long heldSessionCount,
            long pendingRequestCount,
            long deliveredRequestCount,
            long expiredRequestCount) {
    }

    public record HarnessContractSummary(
            String capabilityDigest,
            String contractHash,
            long generation,
            long leaseUntilMs,
            boolean leaseAlive,
            long updatedAtMs) {
    }

    public record HarnessRequestQueueSummary(
            long pending,
            long delivered,
            long expired) {
    }

    public record HarnessFleetSnapshot(
            long capturedAtMs,
            List<HarnessBootSummary> instances,
            List<HarnessContractSummary> contracts,
            HarnessRequestQueueSummary requestQueue) {
    }

    public record HarnessDrainCommand(
            String instanceId,
            boolean draining,
            String reason,
            String idempotencyKey,
            String operatorPrincipal,
            String requestDigest) {
    }

    public record HarnessDrainResult(
            String auditId,
            String instanceId,
            boolean draining,
            String reason,
            String operatorPrincipal,
            long updatedAtMs,
            boolean replayed) {
    }

    public record RecoveryBindingItem(
            String bindingId,
            String tenantId,
            String workspaceId,
            String provisionerKind,
            String bindingState,
            String storageId,
            long runtimeGeneration,
            boolean drainRequested,
            Long lastHealthAtMs,
            long lastActiveAtMs) {
    }

    public record RecoveryStorageFenceItem(
            String tenantId,
            String storageId,
            String storageKind,
            String mountState,
            String maintenanceId,
            long memberCount) {
    }

    public record RecoveryCleanupRetryItem(
            String tenantId,
            String sessionId,
            String ownerRef,
            int failureCount,
            long claimLeaseUntilMs,
            long updatedAtMs) {
    }

    public record RecoveryInboxSnapshot(
            long capturedAtMs,
            Map<String, Map<String, Long>> bindingCountsByProvisioner,
            List<RecoveryBindingItem> bindings,
            List<RecoveryStorageFenceItem> storageFences,
            List<RecoveryCleanupRetryItem> cleanupRetries,
            String nextCursor) {
    }

    public record TenantTopEntry(
            String tenantId,
            long activeTurns,
            long activeRuntimes,
            long activeStreams,
            long outputCaptureBytes,
            long dispatchRetries15m,
            boolean throttled,
            Integer throttleMaxActiveTurns,
            Long throttleExpiresAtMs) {
    }

    public record TenantTopSnapshot(
            long capturedAtMs,
            String sortBy,
            int limit,
            boolean cached,
            List<TenantTopEntry> items) {
    }

    public record TenantThrottleCommand(
            String tenantId,
            Integer maxActiveTurns,
            Long expiresAtMs,
            String reason,
            String idempotencyKey,
            String operatorPrincipal,
            String requestDigest) {
    }

    public record TenantThrottleResult(
            String auditId,
            String tenantId,
            boolean throttled,
            Integer maxActiveTurns,
            Long expiresAtMs,
            String reason,
            String operatorPrincipal,
            long updatedAtMs,
            boolean replayed) {
    }

    public record QueuesSummarySnapshot(
            long capturedAtMs,
            Map<String, Long> operationsByState,
            Map<String, Long> pendingOperationsByKind,
            long pendingOperations,
            long expiredLeaseOperations,
            long activeSchedules,
            long pausedSchedules,
            long blockedSchedules,
            long dueSchedules,
            long failedScheduleOccurrences24h,
            long pendingDeliveries,
            long deadLetterDeliveries,
            Map<String, Long> deadLetterDeliveriesByKind,
            long journalPackLagSessions,
            long maxJournalPackLagRevisions,
            List<OpsAuditRecord> recentAuditLogs) {
    }

    /** What still runs on one Worker: a call whose result is unknown counts, because its command may be alive. */
    public record RuntimeWorkSnapshot(
            long capturedAtMs,
            String provisionRequestId,
            long runningToolCalls,
            long backgroundRuns) {
    }

    public record OpsAuditRecord(
            String auditId,
            String operatorPrincipal,
            String actionKind,
            String targetScope,
            String targetId,
            String reason,
            String outcome,
            long createdAtMs) {
    }
}
