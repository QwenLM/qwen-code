package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.BiFunction;

/** Installation-scoped diagnostics. Absence of a turn is not proof of worker quiescence. */
@Repository
@Profile("managed-local")
public class ManagedLocalResources {
    private static final String INVENTORY = """
            SELECT b.binding_id, b.runtime_generation, b.workspace_id, w.display_name, b.provisioner_kind,
                   b.binding_state, b.last_active_at, r.last_active_at AS session_activity,
                   s.session_id, s.title, b.provision_request_id,
                   CASE WHEN b.provisioner_kind = 'local-process' AND b.binding_state = 'READY'
                        THEN b.resource_handle_json END AS local_handle,
                   EXISTS (SELECT 1 FROM ma_turn t WHERE t.tenant_id = s.tenant_id
                           AND t.session_id = s.session_id
                           AND t.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')) AS busy
            FROM ma_runtime_binding b
            LEFT JOIN ma_workspace w ON w.tenant_id = b.tenant_id AND w.workspace_id = b.workspace_id
            LEFT JOIN ma_runtime_session r ON r.binding_id = b.binding_id
                 AND r.runtime_generation = b.runtime_generation AND r.tenant_id = b.tenant_id
                 AND r.workspace_id = b.workspace_id
            LEFT JOIN ma_session s ON s.tenant_id = b.tenant_id
                 AND s.session_id = COALESCE(r.harness_session_id,
                       CASE WHEN b.isolation_class = 'session' THEN b.isolation_key END)
                 AND s.workspace_id = b.workspace_id AND s.session_kind = 'PUBLIC'
                 AND s.deleted_at IS NULL AND s.retired_at IS NULL
                 AND (s.owner_only = 0 OR s.owner_actor_key = ?)
            WHERE b.tenant_id = ? ORDER BY b.binding_id, s.session_id
            """;

    private final JdbcTemplate jdbc;
    private final String actorId;

    public ManagedLocalResources(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, ManagedAgentSettings settings) {
        this.jdbc = jdbc;
        this.actorId = settings.localOperatorActorId();
    }

    public List<Map<String, Object>> inventory(String tenantId, BiFunction<String, String, Long> processLookup) {
        return jdbc.query(INVENTORY, rows -> {
            List<Map<String, Object>> items = new ArrayList<>();
            Map<String, Object> item = null;
            List<Map<String, String>> sessions = null;
            String previousSession = null;
            long lastActive = 0;
            while (rows.next()) {
                String id = rows.getString("binding_id") + ":" + rows.getLong("runtime_generation");
                if (item == null || !id.equals(item.get("id"))) {
                    item = new LinkedHashMap<>();
                    items.add(item);
                    String workspace = rows.getString("workspace_id");
                    String name = rows.getString("display_name");
                    item.put("id", id);
                    item.put("workspaceId", workspace);
                    item.put("workspaceName", name == null ? workspace : name);
                    item.put("state", "RELEASED".equals(rows.getString("binding_state")) ? "retired" : "unknown");
                    if ("external-workspace".equals(rows.getString("provisioner_kind"))) {
                        item.put("external", true);
                    }
                    String handle = rows.getString("local_handle");
                    if (handle != null) {
                        Long pid = processLookup.apply(rows.getString("provision_request_id"), handle);
                        if (pid != null) {
                            item.put("pid", pid);
                        }
                    }
                    sessions = new ArrayList<>();
                    item.put("sessions", sessions);
                    previousSession = null;
                    lastActive = rows.getLong("last_active_at");
                }
                if (rows.getBoolean("busy") && !"retired".equals(item.get("state"))) {
                    item.put("state", "busy");
                }
                lastActive = Math.max(lastActive, rows.getLong("session_activity"));
                if (lastActive > 0) {
                    item.put("lastActiveAt", Instant.ofEpochMilli(lastActive).toString());
                }
                String session = rows.getString("session_id");
                if (session != null && !session.equals(previousSession)) {
                    String title = rows.getString("title");
                    sessions.add(Map.of("id", session, "title", title == null ? session : title));
                    previousSession = session;
                }
            }
            return items;
        }, actorId, tenantId);
    }
}
