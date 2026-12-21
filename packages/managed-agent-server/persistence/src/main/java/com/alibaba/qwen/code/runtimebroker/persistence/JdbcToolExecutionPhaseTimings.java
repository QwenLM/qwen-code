package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolExecutionPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.CannotGetJdbcConnectionException;
import org.springframework.jdbc.datasource.DataSourceUtils;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Optional;

/**
 * Trace-only persistence operations for {@code ma_tool_execution.phase_timings_json} and
 * sanitized Tool execution diagnostics reads. Never alters execution state, version,
 * request digest, or settled result.
 */
final class JdbcToolExecutionPhaseTimings {
    private static final int BATCH_SIZE = 200;
    private static final ObjectMapper MAPPER = new ObjectMapper();

    private final DataSource dataSource;
    private final boolean persistenceEnabled;

    JdbcToolExecutionPhaseTimings(DataSource dataSource) {
        this(dataSource, true);
    }

    JdbcToolExecutionPhaseTimings(DataSource dataSource, boolean persistenceEnabled) {
        this.dataSource = JdbcRepositorySupport.requireDataSource(dataSource);
        this.persistenceEnabled = persistenceEnabled;
    }

    void mergePhaseTimings(String executionCallId, ToolPhaseTimings delta) {
        if (!persistenceEnabled
                || executionCallId == null || executionCallId.isBlank()
                || delta == null || delta.isEmpty()) {
            return;
        }
        JdbcRepositorySupport.transaction(dataSource, connection -> {
            String select = "SELECT execution_call_id, binding_id, runtime_generation,"
                    + " harness_session_id, turn_id, tool_call_id, phase_timings_json"
                    + " FROM ma_tool_execution WHERE execution_call_id = ? FOR UPDATE";
            String bindingId = null;
            long runtimeGeneration = 0L;
            String harnessSessionId = null;
            String turnId = null;
            String toolCallId = null;
            String currentJson = null;
            boolean found = false;
            try (PreparedStatement statement = JdbcRepositorySupport.statement(connection, select)) {
                JdbcRepositorySupport.setIdentity(statement, 1, executionCallId);
                try (ResultSet result = statement.executeQuery()) {
                    while (result.next()) {
                        if (executionCallId.equals(result.getString("execution_call_id"))) {
                            found = true;
                            bindingId = result.getString("binding_id");
                            runtimeGeneration = result.getLong("runtime_generation");
                            harnessSessionId = result.getString("harness_session_id");
                            turnId = readIdentity(result, "turn_id");
                            toolCallId = result.getString("tool_call_id");
                            currentJson = result.getString("phase_timings_json");
                            break;
                        }
                    }
                }
            }
            if (!found) {
                return null;
            }
            ToolPhaseTimings existing = ToolPhaseTimings.parseOrNull(currentJson);
            ToolPhaseTimings merged = existing == null ? delta : existing.merge(delta);
            if (merged.approvalWaitMs() == null) {
                Long approvalWaitMs = lookupApprovalWaitMs(
                        connection, bindingId, runtimeGeneration,
                        harnessSessionId, turnId, toolCallId);
                if (approvalWaitMs != null) {
                    merged = merged.merge(new ToolPhaseTimings(approvalWaitMs, null, null, null));
                }
            }
            String nextJson = merged.toJson();
            if (Objects.equals(currentJson, nextJson)) {
                return null;
            }
            try (PreparedStatement update = JdbcRepositorySupport.statement(
                    connection,
                    "UPDATE ma_tool_execution SET phase_timings_json = ?"
                            + " WHERE execution_call_id = ?")) {
                update.setString(1, nextJson);
                JdbcRepositorySupport.setIdentity(update, 2, executionCallId);
                update.executeUpdate();
            }
            return null;
        });
    }

    int mergePhaseTimingsByToolCall(String harnessSessionId, String turnId,
            String toolCallId, ToolPhaseTimings delta) {
        if (!persistenceEnabled
                || harnessSessionId == null || harnessSessionId.isBlank()
                || turnId == null || turnId.isBlank()
                || toolCallId == null || toolCallId.isBlank()
                || delta == null || delta.isEmpty()) {
            return 0;
        }
        return JdbcRepositorySupport.transaction(dataSource, connection -> {
            String select = "SELECT execution_call_id, harness_session_id, turn_id, tool_call_id,"
                    + " phase_timings_json FROM ma_tool_execution"
                    + " WHERE harness_session_id = ? AND turn_id = ? AND tool_call_id = ?"
                    + " ORDER BY execution_call_id ASC FOR UPDATE";
            List<MatchedRow> matches = new ArrayList<>();
            try (PreparedStatement statement = JdbcRepositorySupport.statement(connection, select)) {
                JdbcRepositorySupport.setIdentity(statement, 1, harnessSessionId);
                JdbcRepositorySupport.setIdentity(statement, 2, turnId);
                JdbcRepositorySupport.setIdentity(statement, 3, toolCallId);
                try (ResultSet result = statement.executeQuery()) {
                    while (result.next()) {
                        String rowSession = result.getString("harness_session_id");
                        String rowTurn = readIdentity(result, "turn_id");
                        String rowToolCall = result.getString("tool_call_id");
                        if (harnessSessionId.equals(rowSession)
                                && turnId.equals(rowTurn)
                                && toolCallId.equals(rowToolCall)) {
                            matches.add(new MatchedRow(
                                    result.getString("execution_call_id"),
                                    result.getString("phase_timings_json")));
                        }
                    }
                }
            }
            int updated = 0;
            for (MatchedRow match : matches) {
                ToolPhaseTimings existing = ToolPhaseTimings.parseOrNull(match.currentJson());
                ToolPhaseTimings merged = existing == null ? delta : existing.merge(delta);
                String nextJson = merged.toJson();
                if (Objects.equals(match.currentJson(), nextJson)) {
                    continue;
                }
                try (PreparedStatement update = JdbcRepositorySupport.statement(
                        connection,
                        "UPDATE ma_tool_execution SET phase_timings_json = ?"
                                + " WHERE execution_call_id = ?")) {
                    update.setString(1, nextJson);
                    JdbcRepositorySupport.setIdentity(update, 2, match.executionCallId());
                    updated += update.executeUpdate();
                }
            }
            return updated;
        });
    }

    Optional<ToolExecutionPhaseDiagnostics> findPhaseDiagnostics(String executionCallId) {
        if (executionCallId == null || executionCallId.isBlank()) {
            return Optional.empty();
        }
        return JdbcRepositorySupport.read(dataSource, connection -> {
            String sql = "SELECT execution_call_id, turn_id, tool_call_id,"
                    + phaseTimingsSelectSuffix("") + " FROM ma_tool_execution"
                    + " WHERE execution_call_id = ?";
            try (PreparedStatement statement = JdbcRepositorySupport.statement(connection, sql)) {
                JdbcRepositorySupport.setIdentity(statement, 1, executionCallId);
                try (ResultSet result = statement.executeQuery()) {
                    while (result.next()) {
                        if (executionCallId.equals(result.getString("execution_call_id"))) {
                            return Optional.of(mapDiagnostics(result));
                        }
                    }
                }
            }
            return Optional.empty();
        });
    }

    List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsBySession(String harnessSessionId) {
        if (harnessSessionId == null || harnessSessionId.isBlank()) {
            return List.of();
        }
        return JdbcRepositorySupport.read(dataSource, connection -> {
            String sql = "SELECT execution_call_id, harness_session_id, turn_id, tool_call_id,"
                    + phaseTimingsSelectSuffix("") + " FROM ma_tool_execution"
                    + " WHERE harness_session_id = ? ORDER BY execution_call_id ASC";
            List<ToolExecutionPhaseDiagnostics> rows = new ArrayList<>();
            try (PreparedStatement statement = JdbcRepositorySupport.statement(connection, sql)) {
                JdbcRepositorySupport.setIdentity(statement, 1, harnessSessionId);
                try (ResultSet result = statement.executeQuery()) {
                    while (result.next()) {
                        if (harnessSessionId.equals(result.getString("harness_session_id"))) {
                            rows.add(mapDiagnostics(result));
                        }
                    }
                }
            }
            return List.copyOf(rows);
        });
    }

    List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsBySession(
            String tenantId, String harnessSessionId) {
        if (tenantId == null || tenantId.isBlank()
                || harnessSessionId == null || harnessSessionId.isBlank()) {
            return List.of();
        }
        return readInTransactionOrStandalone(connection -> {
            String sql = "SELECT e.execution_call_id, e.harness_session_id, e.turn_id,"
                    + " e.tool_call_id," + phaseTimingsSelectSuffix("e.") + ", b.tenant_id"
                    + " FROM ma_tool_execution e"
                    + " INNER JOIN ma_runtime_binding b"
                    + " ON b.binding_id = e.binding_id"
                    + " AND b.runtime_generation = e.runtime_generation"
                    + " WHERE b.tenant_id = ? AND e.harness_session_id = ?"
                    + " ORDER BY e.execution_call_id ASC";
            List<ToolExecutionPhaseDiagnostics> rows = new ArrayList<>();
            try (PreparedStatement statement = JdbcRepositorySupport.statement(connection, sql)) {
                JdbcRepositorySupport.setIdentity(statement, 1, tenantId);
                JdbcRepositorySupport.setIdentity(statement, 2, harnessSessionId);
                try (ResultSet result = statement.executeQuery()) {
                    while (result.next()) {
                        if (tenantId.equals(result.getString("tenant_id"))
                                && harnessSessionId.equals(result.getString("harness_session_id"))) {
                            rows.add(mapDiagnostics(result));
                        }
                    }
                }
            }
            return List.copyOf(rows);
        });
    }

    List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsByToolCalls(
            String harnessSessionId, Collection<String> toolCallIds) {
        if (harnessSessionId == null || harnessSessionId.isBlank()
                || toolCallIds == null || toolCallIds.isEmpty()) {
            return List.of();
        }
        List<String> unique = new ArrayList<>();
        LinkedHashSet<String> seen = new LinkedHashSet<>();
        for (String toolCallId : toolCallIds) {
            if (toolCallId != null && !toolCallId.isBlank() && seen.add(toolCallId)) {
                unique.add(toolCallId);
            }
        }
        if (unique.isEmpty()) {
            return List.of();
        }
        return JdbcRepositorySupport.read(dataSource, connection -> {
            List<ToolExecutionPhaseDiagnostics> rows = new ArrayList<>();
            for (int start = 0; start < unique.size(); start += BATCH_SIZE) {
                List<String> chunk = unique.subList(start, Math.min(start + BATCH_SIZE, unique.size()));
                String placeholders = String.join(", ", Collections.nCopies(chunk.size(), "?"));
                String sql = "SELECT execution_call_id, harness_session_id, turn_id, tool_call_id,"
                        + phaseTimingsSelectSuffix("") + " FROM ma_tool_execution"
                        + " WHERE harness_session_id = ? AND tool_call_id IN ("
                        + placeholders + ") ORDER BY execution_call_id ASC";
                try (PreparedStatement statement = JdbcRepositorySupport.statement(connection, sql)) {
                    JdbcRepositorySupport.setIdentity(statement, 1, harnessSessionId);
                    for (int i = 0; i < chunk.size(); i++) {
                        JdbcRepositorySupport.setIdentity(statement, i + 2, chunk.get(i));
                    }
                    try (ResultSet result = statement.executeQuery()) {
                        while (result.next()) {
                            if (harnessSessionId.equals(result.getString("harness_session_id"))
                                    && seen.contains(result.getString("tool_call_id"))) {
                                rows.add(mapDiagnostics(result));
                            }
                        }
                    }
                }
            }
            rows.sort(Comparator.comparing(ToolExecutionPhaseDiagnostics::executionCallId));
            return List.copyOf(rows);
        });
    }

    List<ToolExecutionPhaseDiagnostics> listPhaseDiagnosticsByToolCalls(
            String tenantId, String harnessSessionId, Collection<String> toolCallIds) {
        if (tenantId == null || tenantId.isBlank()
                || harnessSessionId == null || harnessSessionId.isBlank()
                || toolCallIds == null || toolCallIds.isEmpty()) {
            return List.of();
        }
        List<String> unique = new ArrayList<>();
        LinkedHashSet<String> seen = new LinkedHashSet<>();
        for (String toolCallId : toolCallIds) {
            if (toolCallId != null && !toolCallId.isBlank() && seen.add(toolCallId)) {
                unique.add(toolCallId);
            }
        }
        if (unique.isEmpty()) {
            return List.of();
        }
        return readInTransactionOrStandalone(connection -> {
            List<ToolExecutionPhaseDiagnostics> rows = new ArrayList<>();
            for (int start = 0; start < unique.size(); start += BATCH_SIZE) {
                List<String> chunk = unique.subList(start, Math.min(start + BATCH_SIZE, unique.size()));
                String placeholders = String.join(", ", Collections.nCopies(chunk.size(), "?"));
                String sql = "SELECT e.execution_call_id, e.harness_session_id, e.turn_id,"
                        + " e.tool_call_id," + phaseTimingsSelectSuffix("e.") + ", b.tenant_id"
                        + " FROM ma_tool_execution e"
                        + " INNER JOIN ma_runtime_binding b"
                        + " ON b.binding_id = e.binding_id"
                        + " AND b.runtime_generation = e.runtime_generation"
                        + " WHERE b.tenant_id = ? AND e.harness_session_id = ?"
                        + " AND e.tool_call_id IN (" + placeholders + ")"
                        + " ORDER BY e.execution_call_id ASC";
                try (PreparedStatement statement = JdbcRepositorySupport.statement(connection, sql)) {
                    JdbcRepositorySupport.setIdentity(statement, 1, tenantId);
                    JdbcRepositorySupport.setIdentity(statement, 2, harnessSessionId);
                    for (int i = 0; i < chunk.size(); i++) {
                        JdbcRepositorySupport.setIdentity(statement, i + 3, chunk.get(i));
                    }
                    try (ResultSet result = statement.executeQuery()) {
                        while (result.next()) {
                            if (tenantId.equals(result.getString("tenant_id"))
                                    && harnessSessionId.equals(result.getString("harness_session_id"))
                                    && seen.contains(result.getString("tool_call_id"))) {
                                rows.add(mapDiagnostics(result));
                            }
                        }
                    }
                }
            }
            rows.sort(Comparator.comparing(ToolExecutionPhaseDiagnostics::executionCallId));
            return List.copyOf(rows);
        });
    }

    private static Long lookupApprovalWaitMs(Connection connection, String bindingId,
            long runtimeGeneration, String harnessSessionId, String turnId, String toolCallId) {
        if (bindingId == null || harnessSessionId == null || turnId == null || toolCallId == null) {
            return null;
        }
        try {
            String tenantId = null;
            String bindingSql = "SELECT binding_id, tenant_id FROM ma_runtime_binding"
                    + " WHERE binding_id = ? AND runtime_generation = ?";
            try (PreparedStatement statement = JdbcRepositorySupport.statement(connection, bindingSql)) {
                JdbcRepositorySupport.setIdentity(statement, 1, bindingId);
                statement.setLong(2, runtimeGeneration);
                try (ResultSet result = statement.executeQuery()) {
                    while (result.next()) {
                        if (bindingId.equals(result.getString("binding_id"))) {
                            tenantId = result.getString("tenant_id");
                            break;
                        }
                    }
                }
            }
            if (tenantId == null || tenantId.isBlank()) {
                return null;
            }
            String actionSql = "SELECT gmt_create, settled_at, options_json FROM ma_session_record"
                    + " WHERE tenant_id = ? AND session_id = ? AND prompt_id = ?"
                    + " AND record_kind = 'ACTION' AND state = 'decided'"
                    + " AND settled_at IS NOT NULL ORDER BY settled_at DESC, id DESC";
            try (PreparedStatement statement = JdbcRepositorySupport.statement(connection, actionSql)) {
                statement.setString(1, tenantId);
                statement.setString(2, harnessSessionId);
                statement.setString(3, turnId);
                try (ResultSet result = statement.executeQuery()) {
                    while (result.next()) {
                        long createdAt = result.getLong("gmt_create");
                        long settledAt = result.getLong("settled_at");
                        if (createdAt < 0L || settledAt < createdAt) {
                            continue;
                        }
                        String optionsJson = result.getString("options_json");
                        if (optionsJson == null || optionsJson.isBlank()) {
                            continue;
                        }
                        JsonNode options = MAPPER.readTree(optionsJson);
                        if (toolCallId.equals(options.path("functionCallId").asText(null))) {
                            return settledAt - createdAt;
                        }
                    }
                }
            }
        } catch (Exception ignored) {
            return null;
        }
        return null;
    }

    private <T> T readInTransactionOrStandalone(JdbcRepositorySupport.SqlWork<T> work) {
        Connection connection;
        try {
            connection = DataSourceUtils.getConnection(dataSource);
        } catch (CannotGetJdbcConnectionException exception) {
            if (exception.getCause() instanceof SQLException sqlException) {
                throw JdbcRepositorySupport.failure(sqlException);
            }
            throw exception;
        }
        try {
            return work.run(connection);
        } catch (SQLException exception) {
            throw JdbcRepositorySupport.failure(exception);
        } finally {
            DataSourceUtils.releaseConnection(connection, dataSource);
        }
    }

    private String phaseTimingsSelectSuffix(String prefix) {
        return persistenceEnabled
                ? " " + prefix + "phase_timings_json, " + prefix + "traceparent"
                : " " + prefix + "traceparent";
    }

    private ToolExecutionPhaseDiagnostics mapDiagnostics(ResultSet result)
            throws SQLException {
        return new ToolExecutionPhaseDiagnostics(
                result.getString("execution_call_id"),
                readIdentity(result, "turn_id"),
                result.getString("tool_call_id"),
                persistenceEnabled ? ToolPhaseTimings.parseOrNull(result.getString("phase_timings_json")) : null,
                TraceContext.extractTraceId(result.getString("traceparent")));
    }

    private static String readIdentity(ResultSet result, String column) throws SQLException {
        Object value = result.getObject(column);
        if (value instanceof byte[] bytes) {
            return new String(bytes, StandardCharsets.UTF_8);
        }
        return result.getString(column);
    }

    private record MatchedRow(String executionCallId, String currentJson) {
    }
}
