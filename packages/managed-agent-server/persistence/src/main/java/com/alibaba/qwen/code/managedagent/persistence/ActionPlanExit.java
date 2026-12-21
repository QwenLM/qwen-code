package com.alibaba.qwen.code.managedagent.persistence;

import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

/**
 * Checks whether an approval Action belongs to a plan-enabled public Turn.
 */
final class ActionPlanExit {
    private ActionPlanExit() {
    }

    static boolean planExit(JdbcTemplate jdbc, String tenantId, String sessionId, JsonNode options) {
        return options.path("v").asInt() == 3 && options.path("toolName").asText().equals("exit_plan_mode")
                && jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn t JOIN ma_session s ON s.tenant_id=t.tenant_id"
                        + " AND s.session_id=t.session_id WHERE t.tenant_id=? AND t.session_id=? AND t.prompt_id=?"
                        + " AND t.is_plan_enabled=TRUE AND s.session_kind='PUBLIC' AND s.parent_session_id IS NULL",
                        Integer.class, tenantId, sessionId, options.path("turnId").asText()) == 1;
    }
}
