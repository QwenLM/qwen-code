package com.alibaba.qwen.code.managedagent.repository;

import java.util.List;
import java.util.Map;
import java.util.Optional;

/**
 * Durable persistence for Session-scoped Deliverable Artifacts and their
 * cross-turn attributions, strictly independent of stdout/stderr tool-output
 * captures.
 */
public interface ManagedDeliverableStore {
    public record TurnAttributionRecord(
            String turnId,
            String action,
            long revision,
            long occurredAt,
            String source,
            String toolName,
            String toolCallId,
            String hookEventName) {
    }

    public record DeliverableRecord(
            String tenantId,
            String sessionId,
            String deliverableId,
            String dedupeKey,
            String kind,
            String storage,
            String source,
            String status,
            String contentStatus,
            String title,
            String description,
            String workspacePath,
            String managedId,
            String url,
            String mimeType,
            Long sizeBytes,
            String sha256,
            String objectKey,
            Map<String, Object> metadata,
            long revision,
            String latestTurnId,
            String toolName,
            String toolCallId,
            String hookEventName,
            long createdAt,
            long updatedAt,
            long version,
            List<TurnAttributionRecord> turnAttributions) {
    }

    public record DeliverablePage(
            List<DeliverableRecord> deliverables,
            boolean hasMore) {
    }

    public record UpsertCommand(
            String deliverableId,
            String dedupeKey,
            String kind,
            String storage,
            String source,
            String contentStatus,
            String title,
            String description,
            String workspacePath,
            String managedId,
            String url,
            String mimeType,
            Long sizeBytes,
            Map<String, Object> metadata,
            String toolName,
            String toolCallId,
            String hookEventName,
            boolean updateOnly) {
    }

    public record UpsertResult(
            DeliverableRecord deliverable,
            String eventType,
            String obsoleteObjectKey) {
    }

    public record ContentProvenance(
            String turnId,
            String source,
            String toolName,
            String toolCallId,
            String hookEventName) {
    }

    public record AttachContentCommand(
            Long expectedRevision,
            String objectKey,
            String sha256,
            long sizeBytes,
            String mimeType,
            ContentProvenance provenance) {
    }

    public record AttachContentOutcome(
            DeliverableRecord deliverable,
            boolean replayed,
            String previousObjectKey) {
    }

    public record WriterAuthorization(
            String writerToken,
            String workspaceId,
            String writerId,
            long writerGeneration) {
    }

    public record InternalRecordResult(
            String turnId,
            List<UpsertResult> results) {
    }

    public List<UpsertResult> recordBatch(String tenantId, String sessionId,
            String turnId, List<UpsertCommand> commands);

    public InternalRecordResult recordInternalBatch(String tenantId,
            String sessionId, String promptId, String explicitTurnId,
            List<UpsertCommand> commands, WriterAuthorization writerAuth);

    public Optional<DeliverableRecord> findDeliverable(String tenantId,
            String sessionId, String deliverableId);

    public default Optional<DeliverableRecord> findDeliverableMetadata(String tenantId,
            String sessionId, String deliverableId) {
        return findDeliverable(tenantId, sessionId, deliverableId);
    }

    public DeliverablePage listDeliverables(String tenantId, String sessionId,
            List<String> turnIds, boolean includeRemoved,
            Long beforeUpdatedAt, String beforeDeliverableId, int limit);

    public Optional<DeliverableRecord> removeDeliverable(String tenantId,
            String sessionId, String deliverableId, String turnId,
            String source);

    public AttachContentOutcome attachContent(String tenantId, String sessionId,
            String deliverableId, AttachContentCommand command);

    public AttachContentOutcome attachContent(String tenantId, String sessionId,
            String deliverableId, AttachContentCommand command,
            WriterAuthorization writerAuth);

    public Optional<String> resolveTurnIdByPromptId(String tenantId,
            String sessionId, String promptId);

    public boolean turnExists(String tenantId, String sessionId, String turnId);
}
