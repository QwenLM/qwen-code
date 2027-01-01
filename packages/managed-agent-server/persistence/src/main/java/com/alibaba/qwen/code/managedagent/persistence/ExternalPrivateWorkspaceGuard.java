package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;

/**
 * Enforces single-actor isolation for {@code EXTERNAL} storage registrations
 * carrying {@code privateOwnerActorId} inside {@code ma_storage.registration_json}.
 * Non-owner actors fail closed so callers fold the refusal to {@code 404}.
 */
final class ExternalPrivateWorkspaceGuard {
    private ExternalPrivateWorkspaceGuard() {
    }

    static boolean admitsWorkspace(JdbcTemplate jdbc, String tenantId, String actorId, String rootWorkspaceId) {
        if (tenantId == null || rootWorkspaceId == null) {
            return false;
        }
        List<String> storageIds = jdbc.queryForList(
                "SELECT storage_id FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?",
                String.class, tenantId, rootWorkspaceId);
        if (storageIds.isEmpty()) {
            return true;
        }
        return admitsStorage(jdbc, tenantId, actorId, storageIds.getFirst());
    }

    static boolean admitsStorage(JdbcTemplate jdbc, String tenantId, String actorId, String storageId) {
        if (storageId == null) {
            return true;
        }
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT storage_kind, registration_json FROM ma_storage"
                        + " WHERE tenant_id = ? AND storage_id = ?",
                tenantId, storageId);
        if (rows.isEmpty()) {
            return true;
        }
        if (rows.size() != 1) {
            return false;
        }
        Map<String, Object> row = rows.getFirst();
        if (!"EXTERNAL".equals(row.get("storage_kind"))) {
            return true;
        }
        return admitsRegistrationJson(actorId, (String) row.get("registration_json"));
    }

    static <T> List<T> filterAdmitted(JdbcTemplate jdbc, String tenantId, String actorId,
            List<T> rows, Function<T, String> storageIdFn, Function<T, String> storageKindFn) {
        if (rows.isEmpty()) {
            return rows;
        }
        List<String> externalStorageIds = new ArrayList<>();
        for (T row : rows) {
            if ("EXTERNAL".equals(storageKindFn.apply(row))) {
                String storageId = storageIdFn.apply(row);
                if (storageId != null) {
                    externalStorageIds.add(storageId);
                }
            }
        }
        if (externalStorageIds.isEmpty()) {
            return rows;
        }
        Map<String, String> registrationByStorage = loadRegistrations(jdbc, tenantId, externalStorageIds);
        List<T> admitted = new ArrayList<>(rows.size());
        for (T row : rows) {
            if (!"EXTERNAL".equals(storageKindFn.apply(row))) {
                admitted.add(row);
                continue;
            }
            String storageId = storageIdFn.apply(row);
            if (storageId != null && registrationByStorage.containsKey(storageId)
                    && admitsRegistrationJson(actorId, registrationByStorage.get(storageId))) {
                admitted.add(row);
            }
        }
        return admitted;
    }

    /**
     * Appends a predicate hiding private {@code EXTERNAL} workspaces the actor
     * does not own from raw-SQL listings (sessions, search, schedules) that
     * authorize through {@code ma_workspace_access} directly and therefore
     * bypass this guard.
     */
    static String notHiddenClause(JdbcTemplate jdbc, String tenantId, String actorId,
            List<Object> arguments, String column) {
        return notHiddenClause(jdbc, tenantId, actorId, arguments, column, 0);
    }

    /**
     * As {@link #notHiddenClause(JdbcTemplate, String, String, List, String)}, bounding the
     * registration scan by {@code timeoutSeconds} when positive so a request deadline covers it.
     */
    static String notHiddenClause(JdbcTemplate jdbc, String tenantId, String actorId,
            List<Object> arguments, String column, int timeoutSeconds) {
        if (tenantId == null) {
            return "";
        }
        List<String> hidden = hiddenStorageIds(jdbc, tenantId, actorId, timeoutSeconds);
        if (hidden.isEmpty()) {
            return "";
        }
        arguments.addAll(hidden);
        return " AND (" + column + " IS NULL OR " + column + " NOT IN ("
                + String.join(", ", Collections.nCopies(hidden.size(), "?")) + "))";
    }

    private static List<String> hiddenStorageIds(JdbcTemplate jdbc, String tenantId, String actorId,
            int timeoutSeconds) {
        List<String> hidden = new ArrayList<>();
        jdbc.query("SELECT storage_id, registration_json FROM ma_storage"
                        + " WHERE tenant_id = ? AND storage_kind = 'EXTERNAL'",
                ToolPublicationRetentionStore.boundedParameters(jdbc, timeoutSeconds, tenantId),
                rs -> {
                    if (!admitsRegistrationJson(actorId, rs.getString("registration_json"))) {
                        hidden.add(rs.getString("storage_id"));
                    }
                });
        return hidden;
    }

    private static Map<String, String> loadRegistrations(JdbcTemplate jdbc, String tenantId,
            Collection<String> storageIds) {
        List<String> distinct = storageIds.stream().distinct().toList();
        String placeholders = String.join(", ", Collections.nCopies(distinct.size(), "?"));
        List<Object> args = new ArrayList<>(distinct.size() + 1);
        args.add(tenantId);
        args.addAll(distinct);
        Map<String, String> result = new HashMap<>(distinct.size() * 2);
        jdbc.query("SELECT storage_id, registration_json FROM ma_storage"
                        + " WHERE tenant_id = ? AND storage_kind = 'EXTERNAL'"
                        + " AND storage_id IN (" + placeholders + ")",
                rs -> {
                    result.put(rs.getString("storage_id"), rs.getString("registration_json"));
                },
                args.toArray());
        return result;
    }

    private static boolean admitsRegistrationJson(String actorId, String registrationJson) {
        if (registrationJson == null) {
            return false;
        }
        try {
            var decoded = ExternalStorageRegistry.decodeRegistration(registrationJson);
            String privateOwner = decoded.privateOwnerActorId();
            return privateOwner == null || (actorId != null && privateOwner.equals(actorId));
        } catch (RuntimeException unreadable) {
            // A registration that cannot be decoded declares no private owner;
            // keeping it visible lets the admission and decode paths return
            // their existing non-retryable refusal rather than folding it into
            // another actor's hidden private Workspace.
            return true;
        }
    }
}
