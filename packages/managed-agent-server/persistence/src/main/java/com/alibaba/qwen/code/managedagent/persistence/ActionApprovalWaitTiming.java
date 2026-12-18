package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRepositorySupport;
import com.fasterxml.jackson.databind.JsonNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import java.util.Objects;

/**
 * Best-effort helper merging {@code approvalWaitMs} into any already-persisted
 * {@code ma_tool_execution} rows when an approval Action transitions to {@code decided}.
 * Strictly scoped by tenant through {@code ma_runtime_binding} and never overwrites a
 * previously recorded {@code approvalWaitMs}.
 */
final class ActionApprovalWaitTiming {
    private static final Logger LOG = LoggerFactory.getLogger(ActionApprovalWaitTiming.class);
    // Bounds lock contention on tool rows so the Action decision commit is never stalled.
    private static final int LOCK_TIMEOUT_SECONDS = 1;

    private ActionApprovalWaitTiming() {
    }

    static void recordDecidedApprovalWait(JdbcTemplate jdbc, String tenantId, String sessionId,
            JsonNode options, JsonNode event) {
        if (jdbc == null || tenantId == null || tenantId.isBlank()
                || sessionId == null || sessionId.isBlank()
                || options == null || event == null) {
            return;
        }
        JsonNode createdNode = options.path("createdAt");
        JsonNode occurredNode = event.path("occurredAt");
        String turnId = options.path("turnId").asText(null);
        String toolCallId = options.path("functionCallId").asText(null);
        if (!createdNode.isIntegralNumber()
                || !occurredNode.isIntegralNumber()
                || turnId == null || turnId.isBlank()
                || toolCallId == null || toolCallId.isBlank()) {
            return;
        }
        long createdAt = createdNode.asLong();
        long occurredAt = occurredNode.asLong();
        if (createdAt < 0L || occurredAt < 0L || occurredAt < createdAt) {
            return;
        }
        ToolPhaseTimings delta = new ToolPhaseTimings(occurredAt - createdAt, null, null, null);
        try {
            List<MatchedExecution> matches = jdbc.query(
                    connection -> {
                        PreparedStatement ps = connection.prepareStatement(
                                "SELECT e.execution_call_id, b.tenant_id, e.harness_session_id, e.turn_id,"
                                        + " e.tool_call_id, e.phase_timings_json"
                                        + " FROM ma_tool_execution e"
                                        + " JOIN ma_runtime_binding b ON b.binding_id = e.binding_id"
                                        + " AND b.runtime_generation = e.runtime_generation"
                                        + " WHERE b.tenant_id = ? AND e.harness_session_id = ?"
                                        + " AND e.turn_id = ? AND e.tool_call_id = ?"
                                        + " ORDER BY e.execution_call_id ASC FOR UPDATE");
                        ps.setQueryTimeout(LOCK_TIMEOUT_SECONDS);
                        ps.setString(1, tenantId);
                        JdbcRepositorySupport.setIdentity(ps, 2, sessionId);
                        JdbcRepositorySupport.setIdentity(ps, 3, turnId);
                        JdbcRepositorySupport.setIdentity(ps, 4, toolCallId);
                        return ps;
                    },
                    (rs, rowNum) -> new MatchedExecution(
                            rs.getString("execution_call_id"),
                            rs.getString("tenant_id"),
                            rs.getString("harness_session_id"),
                            readIdentity(rs, "turn_id"),
                            rs.getString("tool_call_id"),
                            rs.getString("phase_timings_json")));
            for (MatchedExecution match : matches) {
                if (!tenantId.equals(match.tenantId())
                        || !sessionId.equals(match.harnessSessionId())
                        || !turnId.equals(match.turnId())
                        || !toolCallId.equals(match.toolCallId())) {
                    continue;
                }
                ToolPhaseTimings existing = ToolPhaseTimings.parseOrNull(match.currentJson());
                if (existing != null && existing.approvalWaitMs() != null) {
                    continue;
                }
                ToolPhaseTimings merged = existing == null ? delta : existing.merge(delta);
                String nextJson = merged.toJson();
                if (Objects.equals(match.currentJson(), nextJson)) {
                    continue;
                }
                jdbc.update(connection -> {
                    PreparedStatement ps = connection.prepareStatement(
                            "UPDATE ma_tool_execution SET phase_timings_json = ?"
                                    + " WHERE execution_call_id = ?");
                    ps.setQueryTimeout(LOCK_TIMEOUT_SECONDS);
                    ps.setString(1, nextJson);
                    JdbcRepositorySupport.setIdentity(ps, 2, match.executionCallId());
                    return ps;
                });
            }
        } catch (RuntimeException error) {
            LOG.debug("Best-effort approvalWaitMs merge skipped tenant={} session={} turn={} toolCall={}",
                    tenantId, sessionId, turnId, toolCallId, error);
        }
    }

    private static String readIdentity(ResultSet result, String column) throws SQLException {
        Object value = result.getObject(column);
        if (value instanceof byte[] bytes) {
            return new String(bytes, StandardCharsets.UTF_8);
        }
        return result.getString(column);
    }

    private record MatchedExecution(
            String executionCallId,
            String tenantId,
            String harnessSessionId,
            String turnId,
            String toolCallId,
            String currentJson) {
    }
}
