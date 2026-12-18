package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore.require;

/**
 * Projects each newly observed model invocation sample into an immutable
 * {@code hosted_model_attempts} domain record under the Session head fence.
 */
final class ManagedModelAttemptProjection {
    private static final int MAX_ATTEMPT_BYTES = 65_536;
    private final JdbcTemplate jdbc;
    private final JdbcManagedExtensionRecordStore store;

    ManagedModelAttemptProjection(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore store) {
        this.jdbc = jdbc;
        this.store = store;
    }

    void project(String tenantId, String workspaceId, String sessionId, JsonNode statistics, long sequence) {
        JsonNode recent = statistics.path("recent");
        if (!recent.isArray() || recent.isEmpty()) {
            return;
        }
        List<String> executionIds = new ArrayList<>(recent.size());
        for (JsonNode sample : recent) {
            executionIds.add(sample.get("executionId").textValue());
        }
        Set<String> existing = existingExecutionIds(tenantId, sessionId, executionIds);
        if (existing.size() == executionIds.size()) {
            return;
        }
        int version = statistics.get("version").intValue();
        Map<String, String> modelNames = version == 1 ? modelNamesByKey(statistics.path("models")) : Map.of();
        for (JsonNode sample : recent) {
            String executionId = sample.get("executionId").textValue();
            if (existing.contains(executionId)) {
                continue;
            }
            ObjectNode record = normalizeAttempt(sample, version, modelNames);
            ManagedModelDiagnostics.requireAttemptRecord(record);
            String resourceId = storeImmutable(tenantId, workspaceId, sessionId, record);
            long at = record.get("at").longValue();
            long startedAt = record.get("startedAt").longValue();
            JsonNode turnNode = record.get("turnId");
            byte[] turnIdBytes = turnNode.isTextual() ? turnNode.textValue().getBytes(StandardCharsets.UTF_8) : null;
            String ownerRef = JdbcManagedExtensionRecordStore.sessionRecordOwnerRef(
                    sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN, executionId);
            jdbc.update("INSERT INTO ma_session_record (record_kind, tenant_id, workspace_id,"
                            + " session_id, domain, record_id, revision, record_resource_id,"
                            + " gmt_create, started_at, settled_at, first_sequence, turn_id)"
                            + " VALUES ('DOMAIN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    tenantId, workspaceId, sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN,
                    executionId, sequence, resourceId, at, startedAt, at, sequence, turnIdBytes);
            jdbc.update("DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                            + " AND owner_kind = 'SESSION_RECORD' AND owner_ref = ?",
                    tenantId, sessionId, ManagedSchemaKeys.identity(ownerRef));
            JdbcManagedExtensionRecordStore.referenceProjectionResource(
                    jdbc, ownerRef, sequence, tenantId, workspaceId, sessionId, resourceId);
            existing.add(executionId);
        }
    }

    private Set<String> existingExecutionIds(String tenantId, String sessionId, List<String> executionIds) {
        List<Object> args = new ArrayList<>(executionIds.size() + 3);
        args.add(tenantId);
        args.add(sessionId);
        args.add(ManagedModelDiagnostics.ATTEMPTS_DOMAIN);
        args.addAll(executionIds);
        String placeholders = String.join(", ", Collections.nCopies(executionIds.size(), "?"));
        List<String> found = jdbc.queryForList(
                "SELECT record_id FROM ma_session_record WHERE record_kind = 'DOMAIN'"
                        + " AND tenant_id = ? AND session_id = ? AND domain = ? AND record_id IN ("
                        + placeholders + ")",
                String.class, args.toArray());
        return new HashSet<>(found);
    }

    private static Map<String, String> modelNamesByKey(JsonNode models) {
        Map<String, String> map = new HashMap<>();
        if (models != null && models.isArray()) {
            for (JsonNode model : models) {
                JsonNode key = model.get("key");
                JsonNode name = model.get("name");
                if (key != null && key.isTextual() && name != null && name.isTextual()) {
                    map.put(key.textValue(), name.textValue());
                }
            }
        }
        return map;
    }

    private static ObjectNode normalizeAttempt(JsonNode sample, int version, Map<String, String> modelNames) {
        if (version == 2) {
            return (ObjectNode) sample.deepCopy();
        }
        ObjectNode normalized = JsonNodeFactory.instance.objectNode();
        for (String field : List.of("executionId", "source", "modelKey", "at", "outcome", "durationMs",
                "ttftMs", "generationMs", "outputTokens", "failureKind", "statusCode", "backoffRetryOrdinal")) {
            normalized.set(field, sample.get(field).deepCopy());
        }
        long at = sample.get("at").longValue();
        long durationMs = sample.get("durationMs").longValue();
        normalized.put("startedAt", Math.max(0L, at - durationMs));
        String modelName = modelNames.get(sample.get("modelKey").textValue());
        if (modelName == null) {
            normalized.putNull("model");
        } else {
            normalized.put("model", modelName);
        }
        normalized.putNull("turnId");
        normalized.putNull("attemptId");
        normalized.putNull("firstVisibleOffsetMs");
        normalized.putNull("inputTokens");
        normalized.putNull("cachedTokens");
        normalized.putNull("thoughtsTokens");
        normalized.putNull("totalTokens");
        return normalized;
    }

    private String storeImmutable(String tenantId, String workspaceId, String sessionId, JsonNode body) {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        require(bytes.length <= MAX_ATTEMPT_BYTES, "Model attempt projection exceeds 64 KiB.");
        String digest = DigestUtils.sha256Hex(bytes);
        String resourceId = ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND + ":" + digest;
        try {
            jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id,"
                            + " kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                            + " VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', "
                            + ManagedSchemaTime.SQL_NOW + ")",
                    tenantId, workspaceId, sessionId, resourceId, ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND,
                    bytes.length, digest, bytes);
        } catch (DuplicateKeyException ignored) {
            // Same digest already stored for this Session; verify its contents below.
        }
        StoredResource saved = store.readResource(tenantId, sessionId, resourceId);
        require(ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND.equals(saved.kind()) && saved.schemaVersion() == 1
                && Arrays.equals(saved.bytes(), bytes), "Model attempt projection digest conflict.");
        return resourceId;
    }
}
