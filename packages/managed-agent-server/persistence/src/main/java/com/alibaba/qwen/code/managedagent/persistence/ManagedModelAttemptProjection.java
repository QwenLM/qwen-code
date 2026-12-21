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
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore.require;

/**
 * Projects each newly observed model invocation sample into an immutable
 * {@code hosted_model_attempts} domain record under the Session head fence,
 * bounded to the latest {@code maxAttemptsPerSession} rows per Session.
 */
final class ManagedModelAttemptProjection {
    static final int DEFAULT_MAX_ATTEMPTS_PER_SESSION = 1_000;
    private static final int MAX_ATTEMPT_BYTES = 65_536;
    private final JdbcTemplate jdbc;
    private final JdbcManagedExtensionRecordStore store;
    private volatile int maxAttemptsPerSession = DEFAULT_MAX_ATTEMPTS_PER_SESSION;

    ManagedModelAttemptProjection(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore store) {
        this.jdbc = jdbc;
        this.store = store;
    }

    void setMaxAttemptsPerSession(int maxAttemptsPerSession) {
        if (maxAttemptsPerSession < 1) {
            throw new IllegalArgumentException("maxAttemptsPerSession must be >= 1");
        }
        this.maxAttemptsPerSession = maxAttemptsPerSession;
    }

    void project(String tenantId, String workspaceId, String sessionId, JsonNode statistics, long sequence) {
        JsonNode recent = statistics.path("recent");
        if (!recent.isArray() || recent.isEmpty()) {
            return;
        }
        int cap = maxAttemptsPerSession;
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
        List<PendingAttempt> pending = new ArrayList<>(executionIds.size() - existing.size());
        for (JsonNode sample : recent) {
            String executionId = sample.get("executionId").textValue();
            if (!existing.add(executionId)) {
                continue;
            }
            ObjectNode record = normalizeAttempt(sample, version, modelNames);
            ManagedModelDiagnostics.requireAttemptRecord(record);
            long at = record.get("at").longValue();
            long startedAt = record.get("startedAt").longValue();
            JsonNode turnNode = record.get("turnId");
            byte[] turnIdBytes = turnNode.isTextual() ? turnNode.textValue().getBytes(StandardCharsets.UTF_8) : null;
            pending.add(new PendingAttempt(executionId, at, startedAt, turnIdBytes, record));
        }
        if (pending.isEmpty()) {
            return;
        }
        if (pending.size() > cap) {
            pending.sort(Comparator.comparingLong(PendingAttempt::at)
                    .thenComparing(PendingAttempt::executionId));
            pending = new ArrayList<>(pending.subList(pending.size() - cap, pending.size()));
        }

        List<Object[]> recordRows = new ArrayList<>(pending.size());
        List<Object[]> refRows = new ArrayList<>(pending.size());
        for (PendingAttempt item : pending) {
            String resourceId = storeImmutable(tenantId, workspaceId, sessionId, item.record());
            String ownerRef = JdbcManagedExtensionRecordStore.sessionRecordOwnerRef(
                    sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN, item.executionId());
            recordRows.add(new Object[] {
                    tenantId, workspaceId, sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN,
                    item.executionId(), sequence, resourceId,
                    item.at(), item.startedAt(), item.at(), sequence, item.turnIdBytes()});
            refRows.add(new Object[] {
                    ManagedSchemaKeys.identity(ownerRef), sequence,
                    tenantId, workspaceId, sessionId, resourceId});
        }
        jdbc.batchUpdate("INSERT INTO ma_session_record (record_kind, tenant_id, workspace_id,"
                        + " session_id, domain, record_id, revision, record_resource_id,"
                        + " gmt_create, started_at, settled_at, first_sequence, turn_id)"
                        + " VALUES ('DOMAIN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                recordRows);
        jdbc.batchUpdate("INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision,"
                        + " tenant_id, workspace_id, session_id, resource_id, gmt_create) VALUES"
                        + " ('SESSION_RECORD', ?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                refRows);

        long recordedTotal = statistics.path("totals").path("requests").path("total").asLong(0L);
        if (recordedTotal > cap || pending.size() >= cap) {
            evictOverflow(tenantId, sessionId, cap);
        }
    }

    private void evictOverflow(String tenantId, String sessionId, int cap) {
        Long total = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_record WHERE record_kind = 'DOMAIN'"
                        + " AND tenant_id = ? AND session_id = ? AND domain = ? AND delivery_state IS NULL",
                Long.class, tenantId, sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN);
        if (total == null || total <= cap) {
            return;
        }
        int excess = (int) Math.min(total - cap, Integer.MAX_VALUE);
        List<EvictRow> victims = jdbc.query(
                "SELECT record_id, record_resource_id FROM ma_session_record WHERE record_kind = 'DOMAIN'"
                        + " AND tenant_id = ? AND session_id = ? AND domain = ? AND delivery_state IS NULL"
                        + " ORDER BY gmt_create ASC, record_id ASC LIMIT ?",
                (row, index) -> new EvictRow(row.getString(1), row.getString(2)),
                tenantId, sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN, excess);
        if (victims.isEmpty()) {
            return;
        }
        List<Object[]> refDeletes = new ArrayList<>(victims.size());
        List<Object[]> recordDeletes = new ArrayList<>(victims.size());
        Set<String> resourceIds = new LinkedHashSet<>(victims.size());
        for (EvictRow victim : victims) {
            String ownerRef = JdbcManagedExtensionRecordStore.sessionRecordOwnerRef(
                    sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN, victim.recordId());
            refDeletes.add(new Object[] {tenantId, sessionId, ManagedSchemaKeys.identity(ownerRef)});
            recordDeletes.add(new Object[] {
                    tenantId, sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN, victim.recordId()});
            if (victim.resourceId() != null) {
                resourceIds.add(victim.resourceId());
            }
        }
        jdbc.batchUpdate("DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                        + " AND owner_kind = 'SESSION_RECORD' AND owner_ref = ?",
                refDeletes);
        jdbc.batchUpdate("DELETE FROM ma_session_record WHERE record_kind = 'DOMAIN'"
                        + " AND tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?",
                recordDeletes);
        if (!resourceIds.isEmpty()) {
            List<Object[]> resourceDeletes = new ArrayList<>(resourceIds.size());
            for (String resourceId : resourceIds) {
                resourceDeletes.add(new Object[] {
                        tenantId, sessionId, resourceId, ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND,
                        tenantId, sessionId, resourceId});
            }
            jdbc.batchUpdate("DELETE FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                            + " AND resource_id = ? AND kind = ?"
                            + " AND NOT EXISTS (SELECT 1 FROM ma_resource_ref f WHERE f.tenant_id = ?"
                            + " AND f.session_id = ? AND f.resource_id = ?)",
                    resourceDeletes);
        }
    }

    private record PendingAttempt(String executionId, long at, long startedAt,
            byte[] turnIdBytes, ObjectNode record) { }

    private record EvictRow(String recordId, String resourceId) { }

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
            StoredResource saved = store.readResource(tenantId, sessionId, resourceId);
            require(ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND.equals(saved.kind()) && saved.schemaVersion() == 1
                    && Arrays.equals(saved.bytes(), bytes), "Model attempt projection digest conflict.");
        }
        return resourceId;
    }
}
