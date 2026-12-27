package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** The child relay's message body read, split from the store's execution logic. */
final class ChildMessageBodyText {
    private static final String UNAVAILABLE = "Child message body resource is unavailable or corrupt";

    private ChildMessageBodyText() {}

    static String read(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            String tenantId, String sessionId, String resourceId) {
        List<BodyRow> rows = jdbc.query(
                "SELECT storage_kind, inline_bytes, object_key, kind, schema_version, byte_length,"
                        + " sha256, state, deletion_operation_ref"
                        + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                (result, row) -> new BodyRow(
                        result.getString("storage_kind"),
                        result.getBytes("inline_bytes"),
                        ManagedSchemaRows.identity(result, "object_key"),
                        result.getString("state"),
                        result.getString("kind"),
                        result.getInt("schema_version"),
                        ManagedSchemaRows.identity(result, "deletion_operation_ref"),
                        result.getLong("byte_length"),
                        result.getString("sha256")),
                tenantId, sessionId, resourceId);
        if (rows.isEmpty()) {
            throw new IllegalStateException(UNAVAILABLE);
        }
        return resolveBody(objects, rows.getFirst(), () -> {});
    }

    /**
     * Reads only metadata for a candidate set (no {@code inline_bytes} BLOBs),
     * returning {@code byte_length} keyed by {@link #bodyKey} for resources
     * whose metadata passes the same readability check as {@link #read}.
     */
    static Map<String, Long> readBodyLengths(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            String tenantId, List<BodyRef> refs, int timeoutSeconds) {
        Map<String, Long> lengths = new LinkedHashMap<>();
        if (refs.isEmpty()) {
            return lengths;
        }
        StringBuilder sql = new StringBuilder(
                "SELECT session_id, resource_id, storage_kind, object_key, byte_length, state, kind,"
                        + " schema_version, deletion_operation_ref"
                        + " FROM ma_resource WHERE ");
        List<Object> arguments = new ArrayList<>(refs.size() * 2 + 1);
        appendBodyLookupPredicate(sql, arguments, tenantId, refs);
        var parameters = ToolPublicationRetentionStore.boundedParameters(
                jdbc, timeoutSeconds, arguments.toArray());
        jdbc.query(sql.toString(), parameters, result -> {
            String storageKind = result.getString("storage_kind");
            String objectKey = ManagedSchemaRows.identity(result, "object_key");
            if (hasReadableMetadata(result.getString("state"), result.getString("kind"),
                    result.getInt("schema_version"),
                    ManagedSchemaRows.identity(result, "deletion_operation_ref"))
                    && hasReadableStorage(storageKind, objectKey, objects != null)) {
                String key = bodyKey(result.getString("session_id"), result.getString("resource_id"));
                lengths.put(key, result.getLong("byte_length"));
            }
        });
        return lengths;
    }

    /**
     * Batched variant of {@link #read} for one byte-bounded slice of candidates.
     * Absent keys mean the resource is missing or failed verification, which the
     * caller treats exactly like a failed single read.
     */
    static Map<String, String> readBodies(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            String tenantId, List<BodyRef> refs, int timeoutSeconds, Clock clock, long deadlineMillis) {
        Map<String, String> bodies = new LinkedHashMap<>();
        if (refs.isEmpty()) {
            return bodies;
        }
        StringBuilder sql = new StringBuilder(
                "SELECT session_id, resource_id, storage_kind, inline_bytes, object_key, kind, schema_version,"
                        + " byte_length, sha256, state, deletion_operation_ref"
                        + " FROM ma_resource WHERE ");
        List<Object> arguments = new ArrayList<>(refs.size() * 2 + 1);
        appendBodyLookupPredicate(sql, arguments, tenantId, refs);
        var parameters = ToolPublicationRetentionStore.boundedParameters(
                jdbc, timeoutSeconds, arguments.toArray());
        List<PendingExternalBody> external = new ArrayList<>();
        jdbc.query(sql.toString(), parameters, result -> {
            String key = bodyKey(result.getString("session_id"), result.getString("resource_id"));
            BodyRow row = new BodyRow(
                    result.getString("storage_kind"),
                    result.getBytes("inline_bytes"),
                    ManagedSchemaRows.identity(result, "object_key"),
                    result.getString("state"),
                    result.getString("kind"),
                    result.getInt("schema_version"),
                    ManagedSchemaRows.identity(result, "deletion_operation_ref"),
                    result.getLong("byte_length"),
                    result.getString("sha256"));
            if ("OSS_OBJECT".equals(row.storageKind())) {
                external.add(new PendingExternalBody(key, row));
                return;
            }
            try {
                bodies.put(key, resolveBody(objects, row, () -> {}));
            } catch (IllegalStateException unavailable) {
                // Same outcome as a failed single read: caller skips the candidate.
            }
        });
        Runnable deadlineGuard = () -> {
            if (clock != null && clock.millis() >= deadlineMillis) {
                throw new QueryTimeoutException("Session content external body read exceeded deadline");
            }
        };
        for (PendingExternalBody candidate : external) {
            deadlineGuard.run();
            try {
                bodies.put(candidate.key(), resolveBody(objects, candidate.row(), deadlineGuard));
            } catch (IllegalStateException unavailable) {
                // Same outcome as a failed single read: caller skips the candidate.
            }
        }
        return bodies;
    }

    private static void appendBodyLookupPredicate(StringBuilder sql, List<Object> arguments,
            String tenantId, List<BodyRef> refs) {
        sql.append("tenant_id = ? AND (");
        arguments.add(tenantId);
        for (int i = 0; i < refs.size(); i++) {
            if (i > 0) {
                sql.append(" OR ");
            }
            sql.append("(session_id = ? AND resource_id = ?)");
            arguments.add(refs.get(i).sessionId());
            arguments.add(refs.get(i).resourceId());
        }
        sql.append(')');
    }

    static String bodyKey(String sessionId, String resourceId) {
        return sessionId + '\u0000' + resourceId;
    }

    private static boolean hasReadableMetadata(String state, String kind,
            int schemaVersion, String deletionOperationRef) {
        return "REFERENCED".equals(state)
                && "managed-message-parts".equals(kind)
                && schemaVersion == 1
                && deletionOperationRef == null;
    }

    private static boolean hasReadableStorage(String storageKind, String objectKey, boolean hasObjectStore) {
        if ("MYSQL_INLINE".equals(storageKind)) {
            return objectKey == null;
        }
        return "OSS_OBJECT".equals(storageKind) && objectKey != null && hasObjectStore;
    }

    private static String resolveBody(ToolPublicationObjectStore objects, BodyRow row, Runnable guard) {
        if (!hasReadableMetadata(row.state(), row.kind(), row.schemaVersion(), row.deletionOperationRef())) {
            throw new IllegalStateException(UNAVAILABLE);
        }
        byte[] bytes;
        if ("MYSQL_INLINE".equals(row.storageKind())) {
            bytes = row.inlineBytes();
            if (row.objectKey() != null || bytes == null || bytes.length != row.byteLength()
                    || !ToolPublicationContract.sha256(bytes).equals(row.sha256())) {
                throw new IllegalStateException(UNAVAILABLE);
            }
        } else if ("OSS_OBJECT".equals(row.storageKind())) {
            if (row.inlineBytes() != null || row.objectKey() == null) {
                throw new IllegalStateException(UNAVAILABLE);
            }
            bytes = ProjectedMessageParts.readExternalObjectBytes(objects, row.objectKey(),
                    row.byteLength(), row.sha256(), UNAVAILABLE, UNAVAILABLE, guard);
        } else {
            throw new IllegalStateException(UNAVAILABLE);
        }
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private record BodyRow(String storageKind, byte[] inlineBytes, String objectKey, String state,
            String kind, int schemaVersion, String deletionOperationRef, long byteLength, String sha256) {}

    private record PendingExternalBody(String key, BodyRow row) {}

    record BodyRef(String sessionId, String resourceId) {
    }
}
