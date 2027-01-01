package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.AttachContentCommand;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.ContentProvenance;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.DeliverableRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedDeliverableStore.TurnAttributionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.dao.DeadlockLoserDataAccessException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.dao.PessimisticLockingFailureException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import java.io.IOException;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;

final class DeliverableRowMappers {
    private static final int MAX_WRITE_ATTEMPTS = 5;
    private static final long RETRY_BACKOFF_MS = 15L;
    private static final TypeReference<Map<String, Object>> METADATA_TYPE =
            new TypeReference<>() { };

    private DeliverableRowMappers() {
    }

    static RawDeliverable mapDeliverable(ResultSet rs, ObjectMapper objectMapper)
            throws SQLException {
        return new RawDeliverable(
                rs.getString("tenant_id"),
                rs.getString("session_id"),
                rs.getString("deliverable_id"),
                rs.getString("dedupe_key"),
                rs.getString("kind"),
                rs.getString("storage"),
                rs.getString("source"),
                rs.getString("status"),
                rs.getString("content_status"),
                rs.getString("title"),
                rs.getString("description"),
                rs.getString("workspace_path"),
                rs.getString("managed_id"),
                rs.getString("url"),
                rs.getString("mime_type"),
                nullableLong(rs, "size_bytes"),
                rs.getString("sha256"),
                rs.getString("object_key"),
                readMetadata(objectMapper, rs.getString("metadata_json")),
                rs.getLong("revision"),
                rs.getString("latest_turn_id"),
                rs.getString("tool_name"),
                rs.getString("tool_call_id"),
                rs.getString("hook_event_name"),
                rs.getLong("gmt_create"),
                rs.getLong("gmt_modified"),
                rs.getLong("version"));
    }

    static TurnAttributionRow mapAttribution(ResultSet rs, int rowNum)
            throws SQLException {
        return new TurnAttributionRow(
                rs.getString("deliverable_id"),
                new TurnAttributionRecord(
                        rs.getString("turn_id"),
                        rs.getString("action"),
                        rs.getLong("revision"),
                        rs.getLong("occurred_at"),
                        rs.getString("source"),
                        rs.getString("tool_name"),
                        rs.getString("tool_call_id"),
                        rs.getString("hook_event_name")));
    }

    static Long nullableLong(ResultSet rs, String column)
            throws SQLException {
        long value = rs.getLong(column);
        return rs.wasNull() ? null : value;
    }

    static String writeMetadata(ObjectMapper objectMapper, Map<String, Object> metadata) {
        if (metadata == null || metadata.isEmpty()) {
            return null;
        }
        try {
            return objectMapper.writeValueAsString(metadata);
        } catch (IOException error) {
            throw new IllegalStateException("Failed to serialize deliverable metadata",
                    error);
        }
    }

    static Map<String, Object> readMetadata(ObjectMapper objectMapper, String json) {
        if (StringUtils.isBlank(json)) {
            return null;
        }
        try {
            return objectMapper.readValue(json, METADATA_TYPE);
        } catch (IOException error) {
            throw new IllegalStateException("Failed to parse deliverable metadata",
                    error);
        }
    }

    static Map<String, Object> eventPayload(String action, DeliverableRecord record) {
        Map<String, Object> deliverable = new LinkedHashMap<>();
        deliverable.put("id", record.deliverableId());
        deliverable.put("object", "agent.deliverable");
        deliverable.put("session_id", record.sessionId());
        deliverable.put("kind", record.kind());
        deliverable.put("storage", record.storage());
        deliverable.put("source", record.source());
        deliverable.put("status", record.status());
        deliverable.put("content_status", record.contentStatus());
        deliverable.put("title", record.title());
        putIfNonNull(deliverable, "description", record.description());
        putIfNonNull(deliverable, "workspace_path", record.workspacePath());
        putIfNonNull(deliverable, "managed_id", record.managedId());
        putIfNonNull(deliverable, "url", record.url());
        putIfNonNull(deliverable, "mime_type", record.mimeType());
        putIfNonNull(deliverable, "size_bytes", record.sizeBytes());
        putIfNonNull(deliverable, "sha256", record.sha256());
        deliverable.put("revision", record.revision());
        putIfNonNull(deliverable, "turn_id", record.latestTurnId());
        putIfNonNull(deliverable, "tool_name", record.toolName());
        putIfNonNull(deliverable, "tool_call_id", record.toolCallId());
        putIfNonNull(deliverable, "hook_event_name", record.hookEventName());
        deliverable.put("can_read_content",
                "available".equals(record.status())
                        && "available".equals(record.contentStatus())
                        && record.objectKey() != null);
        deliverable.put("created_at", record.createdAt());
        deliverable.put("updated_at", record.updatedAt());

        Map<String, Object> data = new LinkedHashMap<>();
        data.put("action", action);
        data.put("deliverable_id", record.deliverableId());
        data.put("revision", record.revision());
        putIfNonNull(data, "turn_id", record.latestTurnId());
        data.put("deliverable", deliverable);
        return data;
    }

    private static void putIfNonNull(Map<String, Object> target, String key,
            Object value) {
        if (value != null) {
            target.put(key, value);
        }
    }

    static void updateContentAttribution(JdbcTemplate jdbc, RawDeliverable attached, String mergedAction) {
        jdbc.update("UPDATE ma_session_deliverable_turn SET action = ?, revision = ?, source = ?,"
                        + " tool_name = ?, tool_call_id = ?, hook_event_name = ?, occurred_at = ?"
                        + " WHERE tenant_id = ? AND session_id = ? AND deliverable_id = ? AND turn_id = ?",
                mergedAction, attached.revision(), attached.source(), attached.toolName(),
                attached.toolCallId(), attached.hookEventName(), attached.updatedAt(),
                attached.tenantId(), attached.sessionId(), attached.deliverableId(), attached.latestTurnId());
    }

    static <T> T executeWithRetry(Supplier<T> action) {
        for (int attempt = 1; ; attempt++) {
            try {
                return action.get();
            } catch (DuplicateKeyException | PessimisticLockingFailureException
                    | OptimisticConflictException error) {
                if (error instanceof PessimisticLockingFailureException
                        && !(error instanceof DeadlockLoserDataAccessException)
                        && !JournalFencing.deadlockVictim(error)) {
                    throw error;
                }
                if (attempt >= MAX_WRITE_ATTEMPTS) {
                    if (error instanceof OptimisticConflictException) {
                        throw new ManagedAgentException(409,
                                "deliverable_write_conflict",
                                "Concurrent deliverable modification conflicted; retry the request.");
                    }
                    throw error;
                }
                try {
                    Thread.sleep(RETRY_BACKOFF_MS * attempt);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException("Interrupted during deliverable retry",
                            interrupted);
                }
            }
        }
    }

    static Map<String, List<TurnAttributionRecord>> loadAttributions(
            JdbcTemplate jdbc,
            RowMapper<TurnAttributionRow> attributionMapper,
            String tenantId,
            String sessionId,
            List<String> deliverableIds,
            int maxAttributions) {
        if (deliverableIds.isEmpty()) {
            return Map.of();
        }
        if (deliverableIds.size() == 1) {
            String singleId = deliverableIds.getFirst();
            List<TurnAttributionRow> rows = jdbc.query(
                    "SELECT " + ManagedSchemaProjection.SESSION_DELIVERABLE_TURN.columns()
                            + " FROM ma_session_deliverable_turn"
                            + " WHERE tenant_id = ? AND session_id = ?"
                            + " AND deliverable_id = ?"
                            + " ORDER BY occurred_at DESC, id DESC LIMIT ?",
                    attributionMapper, tenantId, sessionId, singleId, maxAttributions);
            if (rows.isEmpty()) {
                return Map.of();
            }
            List<TurnAttributionRecord> records = new ArrayList<>(rows.size());
            for (int index = rows.size() - 1; index >= 0; index--) {
                records.add(rows.get(index).record());
            }
            return Map.of(singleId, List.copyOf(records));
        }
        String columns = ManagedSchemaProjection.SESSION_DELIVERABLE_TURN.columns();
        String placeholders = String.join(", ",
                Collections.nCopies(deliverableIds.size(), "?"));
        List<Object> args = new ArrayList<>(deliverableIds.size() + 3);
        args.add(tenantId);
        args.add(sessionId);
        args.addAll(deliverableIds);
        args.add(maxAttributions);
        List<TurnAttributionRow> rows = jdbc.query(
                "SELECT " + columns + " FROM ("
                        + "SELECT " + columns + ", id,"
                        + " ROW_NUMBER() OVER (PARTITION BY deliverable_id"
                        + " ORDER BY occurred_at DESC, id DESC) AS rn"
                        + " FROM ma_session_deliverable_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND deliverable_id IN (" + placeholders + ")"
                        + ") ranked WHERE rn <= ? ORDER BY occurred_at ASC, id ASC",
                attributionMapper, args.toArray());
        Map<String, List<TurnAttributionRecord>> grouped = new LinkedHashMap<>();
        for (TurnAttributionRow row : rows) {
            grouped.computeIfAbsent(row.deliverableId(), ignored -> new ArrayList<>())
                    .add(row.record());
        }
        grouped.replaceAll((id, list) -> List.copyOf(list));
        return grouped;
    }

    static ManagedAgentException notFound() {
        return new ManagedAgentException(404, "deliverable_not_found",
                "The deliverable was not found.");
    }

    static final class OptimisticConflictException extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    record TurnAttributionRow(
            String deliverableId,
            TurnAttributionRecord record) {
    }

    record RawDeliverable(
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
            long version) {
        DeliverableRecord withAttributions(List<TurnAttributionRecord> list) {
            return new DeliverableRecord(tenantId, sessionId, deliverableId,
                    dedupeKey, kind, storage, source, status, contentStatus,
                    title, description, workspacePath, managedId, url, mimeType,
                    sizeBytes, sha256, objectKey, metadata, revision,
                    latestTurnId, toolName, toolCallId, hookEventName,
                    createdAt, updatedAt, version, list);
        }

        RawDeliverable withRemoved(long nextRevision, String nextTurnId,
                String nextSource, long now) {
            return new RawDeliverable(tenantId, sessionId, deliverableId,
                    dedupeKey, kind, storage, nextSource, "removed", contentStatus,
                    title, description, workspacePath, managedId, url, mimeType,
                    sizeBytes, sha256, objectKey, metadata, nextRevision,
                    nextTurnId, toolName, toolCallId, hookEventName,
                    createdAt, now, version + 1);
        }

        RawDeliverable withAttachedContent(AttachContentCommand command,
                String nextMimeType, long nextRevision, ContentProvenance provenance, long now) {
            return new RawDeliverable(tenantId, sessionId, deliverableId,
                    dedupeKey, kind, storage, provenance == null ? source : provenance.source(), status, "available",
                    title, description, workspacePath, managedId, url, nextMimeType,
                    command.sizeBytes(), command.sha256(), command.objectKey(), metadata, nextRevision,
                    provenance == null ? latestTurnId : provenance.turnId(),
                    provenance == null ? toolName : provenance.toolName(),
                    provenance == null ? toolCallId : provenance.toolCallId(),
                    provenance == null ? hookEventName : provenance.hookEventName(),
                    createdAt, now, version + 1);
        }

        RawDeliverable withReferenced(String nextTurnId, long now) {
            return new RawDeliverable(tenantId, sessionId, deliverableId,
                    dedupeKey, kind, storage, source, status, contentStatus,
                    title, description, workspacePath, managedId, url, mimeType,
                    sizeBytes, sha256, objectKey, metadata, revision,
                    nextTurnId, toolName, toolCallId, hookEventName,
                    createdAt, now, version + 1);
        }

        RawDeliverable withRestored(String nextKind, String nextStorage,
                String nextSource, String nextContentStatus, String nextTitle,
                String nextDescription, String nextWorkspacePath, String nextManagedId,
                String nextUrl, String nextMimeType, Long nextSizeBytes,
                Map<String, Object> nextMetadata, long nextRevision, String nextTurnId,
                String nextToolName, String nextToolCallId, String nextHookEventName,
                long now) {
            return new RawDeliverable(tenantId, sessionId, deliverableId,
                    dedupeKey, nextKind, nextStorage, nextSource, "available",
                    nextContentStatus, nextTitle, nextDescription, nextWorkspacePath,
                    nextManagedId, nextUrl, nextMimeType, nextSizeBytes, null, null,
                    nextMetadata, nextRevision, nextTurnId, nextToolName,
                    nextToolCallId, nextHookEventName, createdAt, now, version + 1);
        }

        RawDeliverable withUpdated(String nextKind, String nextSource,
                String nextContentStatus, String nextTitle, String nextDescription,
                String nextMimeType, Long nextSizeBytes, String nextSha256,
                String nextObjectKey, Map<String, Object> nextMetadata,
                long nextRevision, String nextTurnId, String nextToolName,
                String nextToolCallId, String nextHookEventName, long now) {
            return new RawDeliverable(tenantId, sessionId, deliverableId,
                    dedupeKey, nextKind, storage, nextSource, status,
                    nextContentStatus, nextTitle, nextDescription, workspacePath,
                    managedId, url, nextMimeType, nextSizeBytes, nextSha256,
                    nextObjectKey, nextMetadata, nextRevision, nextTurnId,
                    nextToolName, nextToolCallId, nextHookEventName,
                    createdAt, now, version + 1);
        }
    }
}
