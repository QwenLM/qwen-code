package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONReader;
import com.alibaba.fastjson2.JSONWriter;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Map;

import static com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository.EXECUTION_COLUMNS;

/**
 * The row codec of the Tool execution ledger: column writes, row mapping,
 * JSON codecs and the candidate/replacement identity guards.
 */
final class ToolExecutionRows {
    private ToolExecutionRows() {
    }

    static ToolExecutionRecord selectByIdempotencyKey(
            Connection connection, String key) throws SQLException {
        String sql = "SELECT " + EXECUTION_COLUMNS
                + " FROM ma_tool_execution WHERE idempotency_key = ?";
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            JdbcRepositorySupport.setIdentity(statement, 1, key);
            try (ResultSet result = statement.executeQuery()) {
                if (!result.next()) {
                    return null;
                }
                if (!key.equals(result.getString("idempotency_key"))) {
                    throw new IllegalStateException("Tool idempotency hash collision");
                }
                return mapExecution(result);
            }
        }
    }

    record LockedExecution(ToolExecutionRecord record, String sharedDispatchClass) {
    }

    static LockedExecution selectByExecutionIdWithClassForUpdate(
            Connection connection, String executionCallId) throws SQLException {
        String sql = "SELECT " + EXECUTION_COLUMNS + ", shared_dispatch_class"
                + " FROM ma_tool_execution WHERE execution_call_id = ? FOR UPDATE";
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            statement.setQueryTimeout(10);
            JdbcRepositorySupport.setIdentity(statement, 1, executionCallId);
            try (ResultSet result = statement.executeQuery()) {
                if (!result.next()) {
                    return null;
                }
                if (!executionCallId.equals(result.getString("execution_call_id"))) {
                    throw new IllegalStateException("Tool execution-call hash collision");
                }
                return new LockedExecution(
                        mapExecution(result),
                        result.getString("shared_dispatch_class"));
            }
        }
    }

    static ToolExecutionRecord selectByExecutionId(
            Connection connection, String executionCallId, boolean forUpdate)
            throws SQLException {
        String sql = "SELECT " + EXECUTION_COLUMNS
                + " FROM ma_tool_execution WHERE execution_call_id = ?"
                + (forUpdate ? " FOR UPDATE" : "");
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            if (forUpdate) {
                statement.setQueryTimeout(10);
            }
            JdbcRepositorySupport.setIdentity(statement, 1, executionCallId);
            try (ResultSet result = statement.executeQuery()) {
                if (!result.next()) {
                    return null;
                }
                if (!executionCallId.equals(result.getString("execution_call_id"))) {
                    throw new IllegalStateException("Tool execution-call hash collision");
                }
                return mapExecution(result);
            }
        }
    }

    static void insertExecution(Connection connection,
            ToolExecutionRecord record) throws SQLException {
        insertExecution(connection, record, null);
    }

    static void insertExecution(Connection connection,
            ToolExecutionRecord record, TraceContext trace) throws SQLException {
        String sql = "INSERT INTO ma_tool_execution (" + EXECUTION_COLUMNS
                + ", traceparent, tracestate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, "
                + "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            setExecution(statement, record);
            statement.setString(25, trace == null ? null : trace.traceparent());
            statement.setString(26, trace == null ? null : trace.tracestate());
            statement.executeUpdate();
        }
    }

    static void updateExecution(Connection connection,
            ToolExecutionRecord record) throws SQLException {
        if (!updateExecution(connection, record, null)) {
            throw new SQLException("Tool execution update failed");
        }
    }

    static boolean updateExecutionIfVersion(Connection connection,
            ToolExecutionRecord record, long expectedVersion) throws SQLException {
        return updateExecution(connection, record, expectedVersion);
    }

    private static boolean updateExecution(Connection connection,
            ToolExecutionRecord record, Long expectedVersion) throws SQLException {
        String sql = "UPDATE ma_tool_execution SET execution_state = ?, "
                + "execution_status = ?, result_json = ?, "
                + "last_sequence = ?, is_cancel_requested = ?, "
                + "dispatch_owner = ?, dispatch_lease_until = ?, "
                + "dispatch_generation = ?, record_version = ?, "
                + "settled_at = ?, abandoned_at = ?, loss_evidence_id = ?, "
                + "authorized_dispatch_generation = ?, authorized_binding_version = ? "
                + "WHERE execution_call_id = ?"
                + (expectedVersion == null ? "" : " AND record_version = ?");
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            statement.setString(1, record.getState().name());
            statement.setString(2, record.getExecutionStatus());
            statement.setString(3, toJson(record.getResult()));
            statement.setLong(4, record.getLastSequence());
            statement.setBoolean(5, record.isCancelRequested());
            JdbcRepositorySupport.setIdentity(statement, 6, record.getDispatchOwner());
            JdbcRepositorySupport.setInstant(statement, 7,
                    record.getDispatchLeaseUntil());
            statement.setLong(8, record.getDispatchGeneration());
            statement.setLong(9, record.getVersion());
            JdbcRepositorySupport.setInstant(statement, 10,
                    record.getSettledAt());
            JdbcRepositorySupport.setInstant(statement, 11, record.getAbandonedAt());
            JdbcRepositorySupport.setIdentity(statement, 12, record.getLossEvidenceId());
            statement.setObject(13, record.getAuthorizedDispatchGeneration(), java.sql.Types.BIGINT);
            statement.setObject(14, record.getAuthorizedBindingVersion(), java.sql.Types.BIGINT);
            JdbcRepositorySupport.setIdentity(statement, 15, record.getExecutionCallId());
            if (expectedVersion != null) {
                statement.setLong(16, expectedVersion);
            }
            return statement.executeUpdate() == 1;
        }
    }

    static void setExecution(PreparedStatement statement,
            ToolExecutionRecord record) throws SQLException {
        JdbcRepositorySupport.setIdentity(statement, 1, record.getExecutionCallId());
        JdbcRepositorySupport.setIdentity(statement, 2, record.getIdempotencyKey());
        JdbcRepositorySupport.setIdentity(statement, 3, record.getBindingId());
        statement.setLong(4, record.getRuntimeGeneration());
        JdbcRepositorySupport.setIdentity(statement, 5, record.getHarnessSessionId());
        JdbcRepositorySupport.setIdentity(statement, 6, record.getRuntimeSessionId());
        JdbcRepositorySupport.setIdentity(statement, 7, record.getTurnId());
        JdbcRepositorySupport.setIdentity(statement, 8, record.getToolCallId());
        statement.setString(9, record.getRequestDigest());
        statement.setString(10, toJson(record.getReference()));
        statement.setString(11, record.getState().name());
        statement.setString(12, record.getExecutionStatus());
        statement.setString(13, toJson(record.getResult()));
        statement.setLong(14, record.getLastSequence());
        statement.setBoolean(15, record.isCancelRequested());
        JdbcRepositorySupport.setIdentity(statement, 16, record.getDispatchOwner());
        JdbcRepositorySupport.setInstant(statement, 17,
                record.getDispatchLeaseUntil());
        statement.setLong(18, record.getDispatchGeneration());
        statement.setLong(19, record.getVersion());
        JdbcRepositorySupport.setInstant(statement, 20,
                record.getSettledAt());
        JdbcRepositorySupport.setInstant(statement, 21, record.getAbandonedAt());
        JdbcRepositorySupport.setIdentity(statement, 22, record.getLossEvidenceId());
        statement.setObject(23, record.getAuthorizedDispatchGeneration(), java.sql.Types.BIGINT);
        statement.setObject(24, record.getAuthorizedBindingVersion(), java.sql.Types.BIGINT);
    }

    static ToolExecutionRecord mapExecution(ResultSet result)
            throws SQLException {
        String executionCallId = result.getString("execution_call_id");
        String idempotencyKey = result.getString("idempotency_key");
        String runtimeSessionId = result.getString("runtime_session_id");
        return new ToolExecutionRecord(
                executionCallId, idempotencyKey,
                result.getString("binding_id"),
                result.getLong("runtime_generation"),
                result.getString("harness_session_id"), runtimeSessionId,
                result.getString("turn_id"),
                result.getString("tool_call_id"),
                result.getString("request_digest"),
                fromJson(result.getString("reference_json")),
                ToolExecutionRecord.State.valueOf(
                        result.getString("execution_state")),
                result.getString("execution_status"),
                fromJson(result.getString("result_json")),
                result.getLong("last_sequence"),
                result.getBoolean("is_cancel_requested"),
                result.getString("dispatch_owner"),
                JdbcRepositorySupport.getInstant(result,
                        "dispatch_lease_until"),
                result.getLong("dispatch_generation"),
                result.getLong("record_version"),
                JdbcRepositorySupport.getInstant(result, "settled_at"),
                JdbcRepositorySupport.getInstant(result, "abandoned_at"),
                result.getString("loss_evidence_id"),
                result.getObject("authorized_dispatch_generation", Long.class),
                result.getObject("authorized_binding_version", Long.class));
    }

    static String toJson(Map<String, Object> value) {
        return value == null ? null
                : JSON.toJSONString(value, JSONWriter.Feature.WriteNulls,
                        JSONWriter.Feature.WriteBigDecimalAsPlain);
    }

    static Map<String, Object> fromJson(String value) {
        return value == null ? null : JSON.parseObject(value,
                JSONReader.Feature.DisableReferenceDetect);
    }

    static void requireCandidate(ToolExecutionRecord candidate) {
        if (candidate == null || candidate.getVersion() != 0
                || candidate.getLastSequence() != 0
                || candidate.getState()
                        != ToolExecutionRecord.State.PREPARED
                || candidate.getDispatchOwner() != null
                || candidate.getAuthorizedDispatchGeneration() != null) {
            throw new IllegalArgumentException(
                    "candidate must be a new prepared execution");
        }
        BrokerValues.requireExecutionIdempotencyKey(candidate.getIdempotencyKey());
    }

    static void requireReplacement(ToolExecutionRecord expected,
            ToolExecutionRecord replacement) {
        if (expected == null || replacement == null
                || !expected.sameIdentity(replacement)
                || !expected.sameDispatch(replacement)
                || replacement.getVersion() != expected.getVersion()
                || replacement.getLastSequence()
                        < expected.getLastSequence()) {
            throw new IllegalArgumentException(
                    "replacement must preserve execution identity, dispatch"
                            + " claim, version, and result sequence");
        }
    }
}
