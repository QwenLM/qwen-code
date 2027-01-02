package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.Map;
import java.util.function.Function;

final class ManagedConfigStore {
    static final String UNSETTLED = "SELECT record_id FROM ma_session_record WHERE tenant_id=?"
            + " AND session_id=? AND record_kind='DOMAIN' AND domain='config_install' AND record_id=?"
            + " AND settled_at IS NULL";
    private static final int MAX_CHAIN_STEPS = 4096;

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

    static boolean beforeInitialTurnSubmission(JdbcTemplate jdbc, String tenantId, String sessionId) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id=? AND session_id=? AND (status NOT IN ('CANCELLED', 'FAILED')"
                        + " OR harness_event_epoch IS NOT NULL)", Integer.class, tenantId, sessionId) <= 1
                && jdbc.queryForList("SELECT turn_id FROM ma_turn WHERE tenant_id=? AND session_id=? AND is_submission_attempted=TRUE LIMIT 1"
                        + JdbcLockClauses.share(jdbc), tenantId, sessionId).isEmpty();
    }

    static JsonNode findActivePredecessor(JsonNode previous, Function<JsonNode, JsonNode> readPredecessor) {
        JsonNode cursor = previous;
        for (int step = 0; step < MAX_CHAIN_STEPS && ManagedConfigInstall.isPackageConfig(cursor)
                && !"active".equals(cursor.path("phase").asText()); step++) {
            JsonNode predecessor = cursor.get("previousRecordRef");
            if (predecessor == null || predecessor.isNull()) {
                return null;
            }
            cursor = readPredecessor.apply(predecessor);
        }
        return ManagedConfigInstall.isPackageConfig(cursor) && "active".equals(cursor.path("phase").asText())
                ? cursor : null;
    }

    static boolean isMove(JdbcTemplate jdbc, ManagedExtensionRecordReader configRecords,
            String tenantId, String sessionId, JsonNode body) {
        JsonNode previous = ManagedMcpSettings.find(jdbc, tenantId, sessionId);
        if (!ManagedConfigInstall.isPackageConfig(previous)) {
            return false;
        }
        JsonNode active = activeRecord(configRecords, tenantId, sessionId, previous);
        return ManagedConfigInstall.moves(previous, body, active);
    }

    static void requireTerminatedRuntimeOwner(JdbcTemplate jdbc, ManagedExtensionRecordReader configRecords,
            SessionRecord session, Runnable requireIdle) {
        JsonNode previous = ManagedMcpSettings.find(jdbc, session.tenantId(), session.sessionId());
        JsonNode active = activeRecord(configRecords, session.tenantId(), session.sessionId(), previous);
        if (!hasTerminatedRuntimeOwner(jdbc, configRecords, session, active)) {
            requireIdle.run();
        }
    }

    private static JsonNode activeRecord(ManagedExtensionRecordReader configRecords,
            String tenantId, String sessionId, JsonNode previous) {
        if (!ManagedConfigInstall.isPackageConfig(previous)) {
            return null;
        }
        return "failed".equals(previous.path("phase").asText())
                ? configRecords == null ? null : findActivePredecessor(previous,
                        ref -> configRecords.readRecordResource(tenantId, sessionId, ref))
                : previous;
    }

    private static boolean hasTerminatedRuntimeOwner(JdbcTemplate jdbc,
            ManagedExtensionRecordReader configRecords, SessionRecord session, JsonNode active) {
        if (configRecords == null || session.workspace() == null || active == null) {
            return false;
        }
        JsonNode ownerRef = active.get("rootSnapshotRef");
        if (ownerRef == null || ownerRef.isNull()) {
            return false;
        }
        JsonNode owner;
        try {
            owner = configRecords.readRecordResource(session.tenantId(), session.sessionId(), ownerRef);
        } catch (RuntimeException unreadable) {
            return false;
        }
        JsonNode runtime = owner.path("runtime");
        String bindingId = runtime.path("bindingId").textValue();
        String generationText = runtime.path("generation").textValue();
        if (bindingId == null || bindingId.isBlank()
                || generationText == null || !generationText.matches("[1-9][0-9]{0,18}")) {
            return false;
        }
        long generation = Long.parseLong(generationText);
        var rows = jdbc.query(
                "SELECT loss_evidence_json, stop_evidence_json FROM ma_runtime_binding"
                        + " WHERE binding_id = ? AND runtime_generation = ? AND tenant_id = ?"
                        + " AND workspace_id = ? AND workspace_generation = ? AND storage_id = ?"
                        + " AND binding_state = 'RELEASED' AND loss_evidence_json IS NOT NULL"
                        + " AND stop_evidence_json IS NOT NULL" + JdbcLockClauses.share(jdbc),
                (row, index) -> isProviderTerminated(row.getString(1), row.getString(2)),
                bindingId, generation, session.tenantId(), session.workspace().getWorkspaceId(),
                Long.toString(session.workspace().getWorkspaceGeneration()),
                session.workspace().getStorageId());
        return rows.size() == 1 && Boolean.TRUE.equals(rows.getFirst());
    }

    private static boolean isProviderTerminated(String lossJson, String stopJson) {
        try {
            RuntimeRecoveryEvidence loss = RuntimeRecoveryEvidence.fromJson(lossJson);
            RuntimeRecoveryEvidence stop = RuntimeRecoveryEvidence.fromJson(stopJson);
            return loss != null && stop != null
                    && RuntimeRecoveryEvidence.PROVIDER_TERMINATION.equals(stop.source());
        } catch (RuntimeException invalid) {
            return false;
        }
    }

    private static ManagedAgentException recoveryRequired() {
        return new ManagedAgentException(409,
                "session_config_recovery_required", "The Session configuration operation must be reconciled first.");
    }
}
