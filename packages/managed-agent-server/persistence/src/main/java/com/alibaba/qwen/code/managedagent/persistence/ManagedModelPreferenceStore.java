package com.alibaba.qwen.code.managedagent.persistence;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.util.LinkedHashMap;
import java.util.Map;

@Component
public class ManagedModelPreferenceStore {
    private final JdbcTemplate jdbc;

    public ManagedModelPreferenceStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Map<String, Object> read(String tenant, String actor, String workspace) {
        Map<String, Object> result = new LinkedHashMap<>();
        jdbc.query("SELECT workspace_id, model_id, reasoning_effort FROM ma_model_preference"
                + " WHERE tenant_id = ? AND actor_id = ? AND workspace_id IN ('', ?)", row -> {
                    String model = row.getString("model_id");
                    String effort = row.getString("reasoning_effort");
                    result.put(row.getString("workspace_id").isEmpty() ? "user" : "workspace",
                            effort == null ? Map.of("modelId", model) : Map.of("modelId", model, "reasoningEffort", effort));
                }, tenant, actor, workspace);
        return result;
    }

    public void update(String tenant, String actor, String workspace, String model, String effort) {
        String scope = workspace == null ? "" : workspace;
        if (model == null) {
            jdbc.update("DELETE FROM ma_model_preference WHERE tenant_id = ? AND actor_id = ? AND workspace_id = ?",
                    tenant, actor, scope);
        } else {
            jdbc.update("INSERT INTO ma_model_preference (tenant_id, actor_id, workspace_id, model_id, reasoning_effort)"
                    + " VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE model_id = ?, reasoning_effort = ?",
                    tenant, actor, scope, model, effort, model, effort);
        }
    }
}
