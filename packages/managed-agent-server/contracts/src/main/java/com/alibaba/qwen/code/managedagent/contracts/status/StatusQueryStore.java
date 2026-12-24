package com.alibaba.qwen.code.managedagent.contracts.status;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;

import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/**
 * Read-only status aggregation and delivery-retry receipt persistence boundary.
 * Implementations read only SQL state and never probe or wake IDLE runtimes.
 */
public interface StatusQueryStore {
    record ReadableWorkspaceRow(
            String workspaceId,
            String displayName,
            String state,
            String storageKind,
            String storageState,
            WorkspaceAccess role) {
    }

    record WorkspaceRuntimeRow(
            String workspaceId,
            String bindingState,
            Long lastActiveAt,
            Long lastHealthAt) {
    }

    record SessionRowData(
            String sessionId,
            String workspaceId,
            String title,
            String status,
            String ownerActorKey,
            boolean ownerOnly,
            boolean recoveryProtected,
            String recoveryStatus,
            String activeTurnId,
            String activeTurnStatus,
            int retryCount,
            int queuedMessages,
            boolean queuePaused,
            int pendingApprovals,
            boolean hasRecoveryBlockedMessage,
            long updatedAt) {
    }

    record TenantUsageSnapshot(
            long activeSessions,
            long concurrentTurns,
            long workspaces,
            long storageBytes) {
    }

    record ChannelSummaryRow(
            String channelId,
            String platform,
            String workspaceId,
            String state,
            int pendingDeliveries,
            int failedDeliveries,
            long updatedAt) {
    }

    record AutomationSummaryRow(
            String scheduleId,
            String workspaceId,
            String sessionId,
            String state,
            boolean enabled,
            boolean blocked,
            String lastOutcome,
            int recentFailures,
            long updatedAt) {
    }

    record ClientFilesBindingRow(
            String sessionId,
            String workspaceId,
            long expiresAt) {
    }

    record ChannelDeliveryIncidentRow(
            String channelId,
            String deliveryId,
            String workspaceId,
            String sessionId,
            String transportState,
            long updatedAt) {
    }

    record ScheduleIncidentRow(
            String scheduleId,
            String occurrenceKey,
            String workspaceId,
            String sessionId,
            String outcome,
            String reason,
            long updatedAt) {
    }

    record ChannelTargetRow(
            String channelId,
            String workspaceId,
            String state) {
    }

    record ChannelDeliveryRow(
            String channelId,
            String deliveryId,
            String sourceSessionId,
            String segmentId,
            int segmentOrdinal,
            int segmentCount,
            String transportState,
            String payloadJson,
            Long claimedAt) {
    }

    record DeliveryRetryReceipt(
            String requestDigest,
            String resultJson,
            String state,
            String actorId) {
    }

    List<ReadableWorkspaceRow> listReadableWorkspaces(
            String tenantId,
            String actorId,
            String workspaceIdFilter);

    Map<String, WorkspaceRuntimeRow> latestRuntimeStates(
            String tenantId,
            Collection<String> workspaceIds);

    List<SessionRowData> listVisibleSessions(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds);

    TenantUsageSnapshot measureVisibleUsage(
            String tenantId, String actorId, Collection<String> workspaceIds);

    List<ChannelSummaryRow> listChannelSummaries(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds);

    List<AutomationSummaryRow> listAutomationSummaries(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            long failureWindowStartMs);

    List<ClientFilesBindingRow> listActiveClientFilesBindings(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            long nowMs);

    List<ChannelDeliveryIncidentRow> listChannelDeliveryIncidents(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            int limit);

    List<ScheduleIncidentRow> listScheduleIncidents(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            long failureWindowStartMs,
            int limit);

    Optional<ChannelTargetRow> findChannelTarget(String tenantId, String channelId);

    Optional<ChannelDeliveryRow> findChannelDelivery(
            String tenantId,
            String channelId,
            String deliveryId);

    List<String> listRetryableDeliveryIds(
            String tenantId,
            String actorId,
            String channelId,
            int limit);

    boolean isSessionHiddenByOwnerOnly(String tenantId, String sessionId, String actorId);

    Optional<DeliveryRetryReceipt> findDeliveryRetryReceipt(
            String tenantId,
            String channelId,
            String idempotencyKey);

    boolean tryReserveDeliveryRetryReceipt(
            String tenantId,
            String actorId,
            String channelId,
            String idempotencyKey,
            String requestDigest,
            String resultJson,
            long nowMs);

    void completeDeliveryRetryReceipt(
            String tenantId,
            String channelId,
            String idempotencyKey,
            String resultJson,
            long nowMs);

    boolean fillPendingDeliveryRetryReceiptResultIfAbsent(
            String tenantId,
            String actorId,
            String channelId,
            String idempotencyKey,
            String requestDigest,
            String resultJson,
            long nowMs);

    void deletePendingDeliveryRetryReceipt(
            String tenantId,
            String channelId,
            String idempotencyKey);

    String enqueuePlannedDeliveryRetry(
            String tenantId,
            ChannelDeliveryRow original,
            String resentDeliveryId,
            long nowMs);

    long latestHarnessContractGeneration();
}
