package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.Map;

final class ManagedConfigStore {
    static final String UNSETTLED = "SELECT record_id FROM ma_session_record WHERE tenant_id=?"
            + " AND session_id=? AND record_kind='DOMAIN' AND domain='config_install' AND record_id=?"
            + " AND settled_at IS NULL";

    private ManagedConfigStore() { }

    public static void requireOpen(JdbcTemplate jdbc, String tenantId, String sessionId) {
        if (blocked(jdbc, tenantId, sessionId)) {
            throw recoveryRequired();
        }
    }

    public static boolean blocked(JdbcTemplate jdbc, String tenantId, String sessionId) {
        return !jdbc.queryForList(UNSETTLED + " LIMIT 1" + JdbcLockClauses.share(jdbc),
                tenantId, sessionId, ManagedMcpSettings.RECORD_ID).isEmpty();
    }

    /**
     * Turn admission, under the Session lock. The creation receipt's install settles with a first Turn
     * admitted before its commit, so one that arrives while it activates is admitted as well. That Turn
     * cannot be marked submitted until the install settles (markSubmissionAttempted).
     */
    static void requireOpenForTurn(JdbcTemplate jdbc, ObjectMapper json, JdbcManagedSessionSkills creation,
            String tenantId, String sessionId) {
        if (blocked(jdbc, tenantId, sessionId) && !initialInstallActivating(jdbc, json, creation, tenantId, sessionId)) {
            throw recoveryRequired();
        }
    }

    private static boolean initialInstallActivating(JdbcTemplate jdbc, ObjectMapper json, JdbcManagedSessionSkills creation,
            String tenantId, String sessionId) {
        JsonNode install = ManagedMcpSettings.find(jdbc, tenantId, sessionId);
        if (!"committed".equals(install.path("phase").asText()) || !"apply".equals(install.path("mode").asText())) {
            return false;
        }
        Map<String, Object> initial = creation.initialSelection(tenantId, sessionId);
        // Only the first Turn may arrive while the install activates; a later one waits until it settles.
        return initial != null && json.valueToTree(initial).equals(install.path("command"))
                && jdbc.queryForList("SELECT turn_id FROM ma_turn WHERE tenant_id=? AND session_id=? LIMIT 1",
                        tenantId, sessionId).isEmpty();
    }

    static boolean isBootstrapRevision(JsonNode body) {
        return "apply".equals(body.path("mode").asText()) && body.path("previousConfigRevision").asLong(-1) == 0
                && body.path("configRevision").asLong(-1) == 1
                || "recoverPrevious".equals(body.path("mode").asText()) && body.path("previousConfigRevision").asLong(-1) == 1
                && body.path("configRevision").asLong(-1) == 2;
    }

    private static ManagedAgentException recoveryRequired() {
        return new ManagedAgentException(409,
                "session_config_recovery_required", "The Session configuration operation must be reconciled first.");
    }
}
