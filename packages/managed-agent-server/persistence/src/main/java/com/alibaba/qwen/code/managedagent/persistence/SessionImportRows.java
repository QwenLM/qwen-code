package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.Phase;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;

import java.io.IOException;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import java.util.Map;

final class SessionImportRows {
    static final int MAX_TITLE_CHARS = 512;
    static final String SELECT_COLUMNS =
            "operation_id, tenant_id, actor_id, workspace_id, session_id, state, phase,"
                    + " claim_owner, claim_generation, claim_until, attempt_count, deadline,"
                    + " request_json, result_json, failure_status, failure_code,"
                    + " gmt_create, gmt_modified, completed_at";

    private SessionImportRows() {
    }

    static byte[] operationRefBytes(String tenantId, String importId) {
        return ManagedSchemaKeys.identity(ManagedIdentityRefs.operationRef(
                OperationKind.SESSION_IMPORT.name(), tenantId, "TENANT", tenantId, importId, importId));
    }

    static boolean hasLiveImportClaim(JdbcTemplate jdbc, String tenantId, String sessionId,
            @Nullable RuntimeLifecycleAuthority authority) {
        if (authority == null) {
            return false;
        }
        // Avoid probing ma_operation on ordinary CLOSE/ARCHIVE/DELETE lifecycle traffic:
        // ma_session is already X-locked by the caller's Session root lock, so FOR UPDATE
        // here is a current read with zero extra lock edges. Keep the ma_operation probe
        // non-locking so journal commits never invert against import cancel/complete/fail
        // (which lock ma_operation before ma_session).
        List<String> statuses = jdbc.queryForList(
                "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                String.class, tenantId, sessionId);
        if (statuses.size() != 1 || !"IMPORTING".equals(statuses.getFirst())) {
            return false;
        }
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT claim_generation, claim_until, state, " + ManagedSchemaTime.SQL_NOW + " AS db_now"
                        + " FROM ma_operation"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'"
                        + " AND tenant_id = ? AND session_id = ?",
                operationRefBytes(tenantId, authority.operationId()), tenantId, sessionId);
        if (rows.size() != 1) {
            return false;
        }
        Map<String, Object> row = rows.getFirst();
        Number until = (Number) row.get("claim_until");
        long now = ((Number) row.get("db_now")).longValue();
        return "RUNNING".equals(row.get("state"))
                && ((Number) row.get("claim_generation")).longValue() == authority.claimGeneration()
                && until != null && until.longValue() > now;
    }

    static ManagedAgentException importNotFound() {
        return new ManagedAgentException(404, "session_import_not_found",
                "The Session import was not found.");
    }

    static ManagedAgentException claimSuperseded() {
        return new ManagedAgentException(409, "import_claim_superseded",
                "The Session import claim is no longer active.");
    }

    static ObjectNode parseObjectNode(ObjectMapper mapper, @Nullable String raw) {
        if (StringUtils.isBlank(raw)) {
            return mapper.createObjectNode();
        }
        try {
            JsonNode parsed = mapper.readTree(raw);
            return parsed instanceof ObjectNode objectNode ? objectNode : mapper.createObjectNode();
        } catch (IOException error) {
            throw new IllegalStateException("Stored Session import metadata is invalid JSON.", error);
        }
    }

    static String writeJson(ObjectMapper mapper, Object value) {
        try {
            return mapper.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException("Session import metadata is not valid JSON.", error);
        }
    }

    @Nullable
    static String truncateTitle(@Nullable String title) {
        if (StringUtils.isBlank(title)) {
            return null;
        }
        return truncateChars(title.trim(), MAX_TITLE_CHARS);
    }

    /** Truncates to at most {@code maxChars} UTF-16 units without splitting a surrogate pair. */
    static String truncateChars(String value, int maxChars) {
        if (value.length() <= maxChars) {
            return value;
        }
        int end = 0;
        while (end < value.length()) {
            int step = Character.charCount(value.codePointAt(end));
            if (end + step > maxChars) {
                break;
            }
            end += step;
        }
        return value.substring(0, end);
    }

    static ImportRecord mapRow(ResultSet rs) throws SQLException {
        Phase phase = Phase.fromWire(rs.getString("phase"));
        if (phase == null) {
            phase = Phase.FAILED;
        }
        return new ImportRecord(
                rs.getString("operation_id"),
                rs.getString("tenant_id"),
                rs.getString("actor_id"),
                rs.getString("workspace_id"),
                rs.getString("session_id"),
                rs.getString("state"),
                phase,
                rs.getString("claim_owner"),
                rs.getLong("claim_generation"),
                nullableLong(rs, "claim_until"),
                rs.getInt("attempt_count"),
                nullableLong(rs, "deadline"),
                rs.getString("request_json"),
                rs.getString("result_json"),
                nullableInt(rs, "failure_status"),
                rs.getString("failure_code"),
                rs.getLong("gmt_create"),
                rs.getLong("gmt_modified"),
                nullableLong(rs, "completed_at"));
    }

    @Nullable
    private static Long nullableLong(ResultSet rs, String column) throws SQLException {
        long value = rs.getLong(column);
        return rs.wasNull() ? null : value;
    }

    @Nullable
    private static Integer nullableInt(ResultSet rs, String column) throws SQLException {
        int value = rs.getInt(column);
        return rs.wasNull() ? null : value;
    }

    static boolean isSshStorage(JdbcTemplate jdbc, String tenantId, String storageId) {
        if (StringUtils.isBlank(storageId)) {
            return false;
        }
        Long count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_storage WHERE tenant_id = ? AND storage_id = ? AND storage_kind = 'SSH_LOCAL'",
                Long.class, tenantId, storageId);
        return count != null && count == 1L;
    }

    static void retireImportingSession(JdbcTemplate jdbc, String tenantId, @Nullable String sessionId,
            String importId, long now) {
        if (StringUtils.isBlank(sessionId)) {
            return;
        }
        int retired = jdbc.update(
                "UPDATE ma_session SET status = 'DELETED', deleted_at = ?, retired_at = ?,"
                        + " retirement_operation_id = ?, retirement_generation = retirement_generation + 1,"
                        + " gmt_modified = ?, version = version + 1"
                        + " WHERE tenant_id = ? AND session_id = ? AND status = 'IMPORTING'",
                now, now, importId, now, tenantId, sessionId);
        if (retired == 0) {
            return;
        }
        jdbc.update(
                "UPDATE ma_session_head SET state = 'DELETED', writer_id = NULL, writer_lease_until = NULL,"
                        + " writer_boot_epoch = NULL, lease_token_hash = NULL, latest_checkpoint_resource_id = NULL,"
                        + " is_wake_pending = 0, wake_head_revision = journal_revision, wake_retry_at = 0, gmt_modified = ?"
                        + " WHERE head_kind = 'MANAGED_SESSION' AND tenant_id = ? AND harness_session_id = ?",
                now, tenantId, sessionId);
        SessionResourceCollectionCollector.enqueue(jdbc, tenantId, sessionId, now);
    }

    static boolean releaseUndelivered(JdbcTemplate jdbc, String tenantId, String importId, long claimGeneration) {
        byte[] opRef = operationRefBytes(tenantId, importId);
        List<ImportRecord> rows = jdbc.query(
                "SELECT " + SELECT_COLUMNS + " FROM ma_operation"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT' FOR UPDATE",
                (rs, rowNum) -> mapRow(rs),
                opRef);
        if (rows.size() != 1) {
            return false;
        }
        ImportRecord current = rows.getFirst();
        if (!"RUNNING".equals(current.state()) || current.claimGeneration() != claimGeneration) {
            return false;
        }
        Long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
        if (now == null) {
            throw new IllegalStateException("Database timestamp query returned null.");
        }
        return jdbc.update(
                "UPDATE ma_operation SET state = 'PENDING', delivery_state = 'QUEUED',"
                        + " claim_owner = NULL, claim_until = NULL,"
                        + " attempt_count = CASE WHEN attempt_count > 0 THEN attempt_count - 1 ELSE 0 END,"
                        + " available_at = ?, gmt_modified = ?"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_IMPORT'"
                        + " AND state = 'RUNNING' AND claim_generation = ?",
                now, now, opRef, claimGeneration) == 1;
    }
}
