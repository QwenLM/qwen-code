package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.repository.ManagedModelAttemptStore;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

import static com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore.readBody;
import static com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore.require;

@Repository
public class JdbcManagedModelAttemptStore implements ManagedModelAttemptStore {
    private static final int MAX_PAGE_SCAN = 512;
    private static final int MAX_PAGE_BYTES = 1024 * 1024 - 16 * 1024;
    private static final int MAX_PROJECTION_BYTES = 65_536;
    private static final int LOOKUP_CHUNK = 200;
    private static final int MAX_COMPACTION_BATCH = 64;
    private static final int MAX_COMPACTION_SCAN = 512;
    private final JdbcTemplate jdbc;
    private final JdbcManagedExtensionRecordStore recordStore;

    public JdbcManagedModelAttemptStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            JdbcManagedExtensionRecordStore recordStore) {
        this.jdbc = jdbc;
        this.recordStore = recordStore;
    }

    @Override
    public AttemptPage listAttempts(String tenantId, String sessionId, String promptId, String source,
            long upperSequence, Long beforeAt, String beforeExecutionId, int limit) {
        List<Object> args = new ArrayList<>();
        args.add(tenantId);
        args.add(sessionId);
        args.add(ManagedModelDiagnostics.ATTEMPTS_DOMAIN);
        args.add(upperSequence);
        StringBuilder sql = new StringBuilder(
                "SELECT record_resource_id, gmt_create, record_id, first_sequence FROM ma_session_record"
                        + " WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ?"
                        + " AND domain = ? AND delivery_state IS NULL AND first_sequence <= ?");
        if (promptId != null) {
            sql.append(" AND turn_id = ?");
            args.add(promptId.getBytes(StandardCharsets.UTF_8));
        }
        if (beforeAt != null) {
            sql.append(" AND (gmt_create < ? OR (gmt_create = ? AND record_id < ?))");
            args.add(beforeAt);
            args.add(beforeAt);
            args.add(beforeExecutionId);
        }
        sql.append(" ORDER BY gmt_create DESC, record_id DESC LIMIT ?");
        args.add(MAX_PAGE_SCAN);
        List<AttemptRow> rows = jdbc.query(sql.toString(),
                (row, index) -> new AttemptRow(row.getString(1), row.getLong(2), row.getString(3), row.getLong(4)),
                args.toArray());
        List<JsonNode> items = new ArrayList<>();
        int bytes = 0;
        int checked = 0;
        Long lastTime = beforeAt;
        String lastKey = beforeExecutionId;
        boolean more = false;
        boolean partial = false;
        for (AttemptRow row : rows) {
            StoredResource resource = recordStore.readResource(tenantId, sessionId, row.resourceId());
            require(ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND.equals(resource.kind())
                            && resource.schemaVersion() == 1 && resource.byteLength() <= MAX_PROJECTION_BYTES,
                    "Invalid model attempt projection resource.");
            JsonNode body = readBody(resource);
            ManagedModelDiagnostics.requireAttemptRecord(body);
            if (source == null || source.equals(body.get("source").textValue())) {
                if (items.size() == limit) {
                    more = true;
                    break;
                }
                if (bytes + resource.byteLength() > MAX_PAGE_BYTES) {
                    more = true;
                    partial = true;
                    break;
                }
                items.add(body);
                bytes += Math.toIntExact(resource.byteLength());
            }
            checked++;
            lastTime = row.createdAt();
            lastKey = row.recordId();
        }
        if (!more && checked == MAX_PAGE_SCAN) {
            more = true;
            partial = true;
        }
        return new AttemptPage(List.copyOf(items), more, partial, lastTime, lastKey);
    }

    @Override
    public RecentAttempts listRecentAttempts(String tenantId, String sessionId, long upperSequence, int limit) {
        int capped = Math.max(1, limit);
        int fetchLimit = capped + 1;
        List<AttemptRow> rows = jdbc.query(
                "SELECT record_resource_id, gmt_create, record_id, first_sequence FROM ma_session_record"
                        + " WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ?"
                        + " AND domain = ? AND delivery_state IS NULL AND first_sequence <= ?"
                        + " ORDER BY gmt_create DESC, record_id DESC LIMIT ?",
                (row, index) -> new AttemptRow(row.getString(1), row.getLong(2), row.getString(3), row.getLong(4)),
                tenantId, sessionId, ManagedModelDiagnostics.ATTEMPTS_DOMAIN, upperSequence, fetchLimit);
        List<JsonNode> items = new ArrayList<>();
        boolean truncated = false;
        for (AttemptRow row : rows) {
            if (items.size() == capped) {
                truncated = true;
                break;
            }
            StoredResource resource = recordStore.readResource(tenantId, sessionId, row.resourceId());
            require(ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND.equals(resource.kind())
                            && resource.schemaVersion() == 1 && resource.byteLength() <= MAX_PROJECTION_BYTES,
                    "Invalid model attempt projection resource.");
            JsonNode body = readBody(resource);
            ManagedModelDiagnostics.requireAttemptRecord(body);
            items.add(body);
        }
        return new RecentAttempts(List.copyOf(items), truncated);
    }

    @Override
    public long countSessionTurns(String tenantId, String sessionId) {
        Long count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenantId, sessionId);
        return count == null ? 0L : count;
    }

    @Override
    public List<TurnWindow> listSessionTurns(String tenantId, String sessionId, int limit) {
        return jdbc.query(
                "SELECT turn_id, gmt_create, completed_at, model_id, status FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY gmt_create DESC, turn_id DESC LIMIT ?",
                (row, index) -> {
                    long completed = row.getLong(3);
                    Long completedAt = row.wasNull() ? null : completed;
                    return new TurnWindow(row.getString(1), row.getLong(2), completedAt,
                            row.getString(4), row.getString(5));
                },
                tenantId, sessionId, Math.max(1, limit));
    }

    @Override
    public List<Long> listCompactionTimestamps(String tenantId, String sessionId, long upperSequence, int limit) {
        int capped = Math.max(1, limit);
        List<Long> timestamps = new ArrayList<>();
        Long beforeTime = null;
        String beforeRecordId = null;
        int scanned = 0;
        while (timestamps.size() < capped && scanned < MAX_COMPACTION_SCAN) {
            int batch = Math.min(MAX_COMPACTION_BATCH, MAX_COMPACTION_SCAN - scanned);
            List<Object> args = new ArrayList<>();
            args.add(tenantId);
            args.add(sessionId);
            args.add(upperSequence);
            StringBuilder sql = new StringBuilder(
                    "SELECT record_resource_id, settled_at, gmt_create, record_id FROM ma_session_record"
                            + " WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ?"
                            + " AND domain = 'history_maintenance' AND delivery_state IS NULL"
                            + " AND first_sequence <= ? AND settled_at IS NOT NULL");
            if (beforeTime != null) {
                sql.append(" AND (gmt_create < ? OR (gmt_create = ? AND record_id < ?))");
                args.add(beforeTime);
                args.add(beforeTime);
                args.add(beforeRecordId);
            }
            sql.append(" ORDER BY gmt_create DESC, record_id DESC LIMIT ?");
            args.add(batch);
            List<CompactionRow> rows = jdbc.query(sql.toString(),
                    (row, index) -> new CompactionRow(row.getString(1), row.getLong(2),
                            row.getLong(3), row.getString(4)),
                    args.toArray());
            if (rows.isEmpty()) {
                break;
            }
            for (CompactionRow row : rows) {
                scanned++;
                StoredResource resource = recordStore.readResource(tenantId, sessionId, row.resourceId());
                if (resource.byteLength() <= MAX_PROJECTION_BYTES
                        && "compressed".equals(readBody(resource).path("outcome").textValue())) {
                    timestamps.add(row.settledAt());
                    if (timestamps.size() == capped) {
                        break;
                    }
                }
            }
            CompactionRow last = rows.get(rows.size() - 1);
            beforeTime = last.createdAt();
            beforeRecordId = last.recordId();
            if (rows.size() < batch) {
                break;
            }
        }
        return List.copyOf(timestamps);
    }

    @Override
    public Map<String, String> publicTurnIds(String tenantId, String sessionId, Collection<String> promptIds) {
        Map<String, String> result = new HashMap<>();
        List<String> distinct = promptIds.stream().filter(Objects::nonNull).distinct().toList();
        for (int from = 0; from < distinct.size(); from += LOOKUP_CHUNK) {
            List<String> chunk = distinct.subList(from, Math.min(distinct.size(), from + LOOKUP_CHUNK));
            List<Object> args = new ArrayList<>(chunk.size() + 2);
            args.add(tenantId);
            args.add(sessionId);
            args.addAll(chunk);
            jdbc.query("SELECT prompt_id, turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                            + " AND prompt_id IN (" + String.join(", ", Collections.nCopies(chunk.size(), "?")) + ")",
                    row -> {
                        result.put(row.getString(1), row.getString(2));
                    }, args.toArray());
        }
        return result;
    }

    @Override
    public String promptIdOf(String tenantId, String sessionId, String turnId) {
        List<String> found = jdbc.queryForList(
                "SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                String.class, tenantId, sessionId, turnId);
        return found.isEmpty() ? null : found.get(0);
    }

    private record AttemptRow(String resourceId, long createdAt, String recordId, long firstSequence) { }

    private record CompactionRow(String resourceId, long settledAt, long createdAt, String recordId) { }
}
