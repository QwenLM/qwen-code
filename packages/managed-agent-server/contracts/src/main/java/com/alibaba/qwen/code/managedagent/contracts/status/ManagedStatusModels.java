package com.alibaba.qwen.code.managedagent.contracts.status;

import java.util.List;

/**
 * Closed tenant-facing status projection models for Surface A.
 * None of these records carry physical infrastructure identifiers (PID, endpoint,
 * binding ID, boot ID, host path, or raw stack traces).
 */
public final class ManagedStatusModels {
    private ManagedStatusModels() {
    }

    public record TenantQuota(
            String tenantId,
            int maxActiveSessions,
            int maxConcurrentTurns,
            int maxWorkspaces,
            long maxStorageBytes,
            long createdAt,
            long updatedAt) {
    }

    public record QuotaDimension(
            long used,
            long limit,
            String state) {
    }

    public record QuotaSnapshot(
            QuotaDimension activeSessions,
            QuotaDimension concurrentTurns,
            QuotaDimension workspaces,
            QuotaDimension storageBytes) {
    }

    public record ControlPlaneOverview(
            String status,
            String serverVersion,
            long contractGeneration) {
    }

    public record AttentionCounts(
            int pendingApprovals,
            int queuedMessages,
            int recoveryBlocked,
            int failedDeliveries,
            int failedSchedules) {
    }

    public record SessionCounts(
            int total,
            int active,
            int runningTurns,
            int idle,
            int attentionRequired) {
    }

    public record WorkspaceStatusEntry(
            String workspaceId,
            String displayName,
            String role,
            String storageKind,
            String storageState,
            String runtimeState,
            int activeSessions,
            int runningTurns,
            int queuedMessages,
            int pendingApprovals,
            int failedDeliveries,
            int failedSchedules,
            Long lastActiveAt,
            Long lastHealthAt,
            String recoverySessionId,
            String recoveryTurnId) {
    }

    public record ChannelStatusEntry(
            String channelId,
            String platform,
            String workspaceId,
            String state,
            int pendingDeliveries,
            int failedDeliveries,
            long updatedAt) {
    }

    public record AutomationStatusEntry(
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

    public record ClientFilesStatusEntry(
            String sessionId,
            String workspaceId,
            boolean connected,
            long expiresAt) {
    }

    public record StatusSummary(
            String tenantId,
            String actorId,
            long generatedAt,
            ControlPlaneOverview controlPlane,
            QuotaSnapshot quota,
            AttentionCounts attention,
            SessionCounts sessions,
            List<WorkspaceStatusEntry> workspaces,
            List<ChannelStatusEntry> channels,
            List<AutomationStatusEntry> automations,
            List<ClientFilesStatusEntry> clientFiles) {
    }

    public record SessionStatusRow(
            String sessionId,
            String workspaceId,
            String role,
            String title,
            String status,
            String activeTurnId,
            String activeTurnStatus,
            int retryCount,
            int queuedMessages,
            boolean queuePaused,
            int pendingApprovals,
            boolean recoveryBlocked,
            boolean ownerOnly,
            boolean ownedByCaller,
            Long lastActiveAt,
            long updatedAt) {
    }

    public record SessionStatusPage(
            List<SessionStatusRow> items,
            String nextCursor,
            boolean hasMore) {
    }

    public record IncidentItem(
            String incidentId,
            String kind,
            String severity,
            String workspaceId,
            String sessionId,
            String resourceId,
            String channelId,
            String deliveryId,
            String scheduleId,
            String state,
            String summaryCode,
            boolean retryable,
            long occurredAt) {
    }

    public record IncidentPage(
            List<IncidentItem> items,
            String nextCursor,
            boolean hasMore) {
    }

    public record ChannelDeliveryRetryResult(
            String channelId,
            String deliveryId,
            String resentDeliveryId,
            String state,
            boolean replayed) {
    }

    public record ChannelDeliveryBatchRetryResult(
            String channelId,
            String deliveryId,
            String resentDeliveryId,
            String state,
            int acceptedCount,
            int skippedCount,
            boolean replayed) {
    }
}
