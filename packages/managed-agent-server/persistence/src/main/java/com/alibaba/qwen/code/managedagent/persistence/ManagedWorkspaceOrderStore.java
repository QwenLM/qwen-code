package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Per-actor presentation order for Managed Workspaces. Both reads and writes
 * silently omit unreadable workspace IDs so callers cannot probe foreign or
 * revoked workspace existence.
 */
@Component
public class ManagedWorkspaceOrderStore {
    public static final int MAX_WORKSPACE_IDS = 1_000;
    public static final int MAX_WORKSPACE_ID_LENGTH = 128;
    public static final int MAX_JSON_BYTES = 1_048_576;
    private static final int READABLE_BATCH_SIZE = 200;
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final TypeReference<List<String>> STRING_LIST = new TypeReference<>() {
    };

    private final JdbcTemplate jdbc;
    private final JdbcManagedWorkspaceRegistry workspaces;

    public ManagedWorkspaceOrderStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            JdbcManagedWorkspaceRegistry workspaces) {
        this.jdbc = jdbc;
        this.workspaces = workspaces;
    }

    public List<String> get(String tenantId, String actorId) {
        requireActor(tenantId, actorId);
        List<String> rows = jdbc.query(
                "SELECT workspace_ids_json FROM ma_actor_workspace_order WHERE tenant_id = ? AND actor_key = ?",
                (rs, index) -> rs.getString("workspace_ids_json"), tenantId, actorId);
        if (rows.isEmpty()) {
            return List.of();
        }
        List<String> stored = parseStoredIds(rows.getFirst());
        if (stored.isEmpty()) {
            return List.of();
        }
        return filterReadable(tenantId, actorId, stored);
    }

    public List<String> set(String tenantId, String actorId, List<String> workspaceIds) {
        requireActor(tenantId, actorId);
        List<String> normalized = validateAndDeduplicate(workspaceIds);
        List<String> readable = filterReadable(tenantId, actorId, normalized);
        if (readable.isEmpty()) {
            jdbc.update("DELETE FROM ma_actor_workspace_order WHERE tenant_id = ? AND actor_key = ?",
                    tenantId, actorId);
            return List.of();
        }
        String encoded = encodeIds(readable);
        long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
        upsert(tenantId, actorId, encoded, now);
        return readable;
    }

    private void upsert(String tenantId, String actorId, String encoded, long now) {
        for (int attempt = 0; attempt < 2; attempt++) {
            if (updateRow(tenantId, actorId, encoded, now) > 0) {
                return;
            }
            // With useAffectedRows=true an identical rewrite also reports zero,
            // so only treat the row as already written when its payload matches.
            if (rowMatches(tenantId, actorId, encoded)) {
                return;
            }
            try {
                jdbc.update(
                        "INSERT INTO ma_actor_workspace_order"
                                + " (tenant_id, actor_key, workspace_ids_json, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, ?, ?, ?)",
                        tenantId, actorId, encoded, now, now);
                return;
            } catch (DuplicateKeyException race) {
                if (attempt == 1
                        && updateRow(tenantId, actorId, encoded, now) == 0
                        && !rowMatches(tenantId, actorId, encoded)) {
                    throw new ManagedAgentException(409, "workspace_order_conflict",
                            "The workspace order changed concurrently; retry.");
                }
            }
        }
    }

    private boolean rowMatches(String tenantId, String actorId, String encoded) {
        Integer count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_actor_workspace_order"
                        + " WHERE tenant_id = ? AND actor_key = ? AND workspace_ids_json = ?",
                Integer.class, tenantId, actorId, encoded);
        return count != null && count > 0;
    }

    private int updateRow(String tenantId, String actorId, String encoded, long now) {
        return jdbc.update(
                "UPDATE ma_actor_workspace_order SET workspace_ids_json = ?, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND actor_key = ?",
                encoded, now, tenantId, actorId);
    }

    private List<String> filterReadable(String tenantId, String actorId, List<String> candidates) {
        if (candidates.isEmpty()) {
            return List.of();
        }
        Set<String> allowed = new LinkedHashSet<>();
        for (int offset = 0; offset < candidates.size(); offset += READABLE_BATCH_SIZE) {
            int end = Math.min(candidates.size(), offset + READABLE_BATCH_SIZE);
            List<String> batch = candidates.subList(offset, end);
            allowed.addAll(workspaces.findReadable(tenantId, actorId, batch).keySet());
            // A removed Workspace keeps its grants for restoration but is gone
            // from the sidebar, so it must not stay probeable through order.
            allowed.removeAll(removedIds(tenantId, batch));
        }
        if (allowed.isEmpty()) {
            return List.of();
        }
        List<String> filtered = new ArrayList<>(allowed.size());
        for (String id : candidates) {
            if (allowed.contains(id)) {
                filtered.add(id);
            }
        }
        return List.copyOf(filtered);
    }

    private Set<String> removedIds(String tenantId, List<String> batch) {
        String plain = String.join(", ", Collections.nCopies(batch.size(), "?"));
        List<Object> arguments = new ArrayList<>(batch.size() + 1);
        arguments.add(tenantId);
        arguments.addAll(batch);
        return new HashSet<>(jdbc.query(
                "SELECT workspace_id FROM ma_workspace WHERE tenant_id = ?"
                        + " AND workspace_id IN (" + plain + ") AND state = 'REMOVED'",
                (result, row) -> result.getString(1), arguments.toArray()));
    }

    private static List<String> validateAndDeduplicate(List<String> workspaceIds) {
        if (workspaceIds == null) {
            throw invalid("workspaceIds is required.");
        }
        if (workspaceIds.size() > MAX_WORKSPACE_IDS) {
            throw invalid("workspaceIds exceeds the maximum length of " + MAX_WORKSPACE_IDS + ".");
        }
        Set<String> seen = new LinkedHashSet<>(workspaceIds.size());
        for (String raw : workspaceIds) {
            if (raw == null || raw.isEmpty() || raw.length() > MAX_WORKSPACE_ID_LENGTH
                    || !raw.equals(raw.trim()) || hasControlCharacter(raw)) {
                throw invalid("workspaceIds contains an invalid workspace identifier.");
            }
            seen.add(raw);
        }
        return List.copyOf(seen);
    }

    private static boolean hasControlCharacter(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) {
                return true;
            }
        }
        return false;
    }

    private static String encodeIds(List<String> ids) {
        try {
            String json = JSON.writeValueAsString(ids);
            if (json.getBytes(StandardCharsets.UTF_8).length > MAX_JSON_BYTES) {
                throw invalid("workspaceIds exceeds the maximum serialized size.");
            }
            return json;
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Failed to serialize workspace order.", error);
        }
    }

    private static List<String> parseStoredIds(String rawJson) {
        if (rawJson == null || rawJson.isBlank()) {
            return List.of();
        }
        try {
            List<String> parsed = JSON.readValue(rawJson, STRING_LIST);
            if (parsed == null || parsed.isEmpty()) {
                return List.of();
            }
            Set<String> seen = new LinkedHashSet<>(parsed.size());
            for (String item : parsed) {
                if (item != null && !item.isEmpty() && item.length() <= MAX_WORKSPACE_ID_LENGTH
                        && item.equals(item.trim()) && !hasControlCharacter(item)) {
                    seen.add(item);
                }
            }
            return List.copyOf(seen);
        } catch (JsonProcessingException error) {
            return List.of();
        }
    }

    private static void requireActor(String tenantId, String actorId) {
        if (actorId == null || actorId.isBlank()) {
            throw new ManagedAgentException(401, "actor_required", "An authenticated actor is required.");
        }
        try {
            ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        } catch (IllegalArgumentException error) {
            throw invalid(error.getMessage());
        }
    }

    private static ManagedAgentException invalid(String message) {
        return new ManagedAgentException(400, "invalid_request", message);
    }
}
