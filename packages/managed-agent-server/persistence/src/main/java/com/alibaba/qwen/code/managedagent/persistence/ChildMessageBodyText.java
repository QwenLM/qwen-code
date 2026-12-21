package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** The child relay's message body read, split from the store's execution logic. */
final class ChildMessageBodyText {
    private ChildMessageBodyText() {}

    static String read(JdbcTemplate jdbc, String tenantId, String sessionId, String resourceId) {
        return jdbc.query(
                "SELECT inline_bytes, kind, schema_version, byte_length, sha256, state, deletion_operation_ref"
                        + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                (result, row) -> verifiedBody(result.getBytes("inline_bytes"),
                        result.getString("state"), result.getString("kind"),
                        result.getInt("schema_version"), result.getString("deletion_operation_ref"),
                        result.getLong("byte_length"), result.getString("sha256")),
                tenantId, sessionId, resourceId)
                .stream().findFirst()
                .orElseThrow(() -> new IllegalStateException("Child message body resource is unavailable or corrupt"));
    }

    /**
     * Reads only metadata for a candidate set (no {@code inline_bytes} BLOBs),
     * returning {@code byte_length} keyed by {@link #bodyKey} for resources
     * whose metadata passes the same readability check as {@link #read}.
     */
    static Map<String, Long> readBodyLengths(JdbcTemplate jdbc, String tenantId,
            List<BodyRef> refs, int timeoutSeconds) {
        Map<String, Long> lengths = new LinkedHashMap<>();
        if (refs.isEmpty()) {
            return lengths;
        }
        StringBuilder sql = new StringBuilder(
                "SELECT session_id, resource_id, byte_length, state, kind,"
                        + " schema_version, deletion_operation_ref"
                        + " FROM ma_resource WHERE ");
        List<Object> arguments = new ArrayList<>(refs.size() * 2 + 1);
        appendBodyLookupPredicate(sql, arguments, tenantId, refs);
        var parameters = ToolPublicationRetentionStore.boundedParameters(
                jdbc, timeoutSeconds, arguments.toArray());
        jdbc.query(sql.toString(), parameters, result -> {
            if (hasReadableMetadata(result.getString("state"), result.getString("kind"),
                    result.getInt("schema_version"), result.getString("deletion_operation_ref"))) {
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
    static Map<String, String> readBodies(JdbcTemplate jdbc, String tenantId,
            List<BodyRef> refs, int timeoutSeconds) {
        Map<String, String> bodies = new LinkedHashMap<>();
        if (refs.isEmpty()) {
            return bodies;
        }
        StringBuilder sql = new StringBuilder(
                "SELECT session_id, resource_id, inline_bytes, kind, schema_version,"
                        + " byte_length, sha256, state, deletion_operation_ref"
                        + " FROM ma_resource WHERE ");
        List<Object> arguments = new ArrayList<>(refs.size() * 2 + 1);
        appendBodyLookupPredicate(sql, arguments, tenantId, refs);
        var parameters = ToolPublicationRetentionStore.boundedParameters(
                jdbc, timeoutSeconds, arguments.toArray());
        jdbc.query(sql.toString(), parameters, result -> {
            String key = bodyKey(result.getString("session_id"), result.getString("resource_id"));
            try {
                bodies.put(key, verifiedBody(
                        result.getBytes("inline_bytes"), result.getString("state"),
                        result.getString("kind"), result.getInt("schema_version"),
                        result.getString("deletion_operation_ref"),
                        result.getLong("byte_length"), result.getString("sha256")));
            } catch (IllegalStateException unavailable) {
                // Same outcome as a failed single read: caller skips the candidate.
            }
        });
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

    private static String verifiedBody(byte[] bytes, String state, String kind,
            int schemaVersion, String deletionOperationRef, long byteLength, String sha256) {
        if (!hasReadableMetadata(state, kind, schemaVersion, deletionOperationRef)
                || bytes == null
                || bytes.length != byteLength
                || !ToolPublicationContract.sha256(bytes).equals(sha256)) {
            throw new IllegalStateException("Child message body resource is unavailable or corrupt");
        }
        return new String(bytes, StandardCharsets.UTF_8);
    }

    record BodyRef(String sessionId, String resourceId) {
    }
}
