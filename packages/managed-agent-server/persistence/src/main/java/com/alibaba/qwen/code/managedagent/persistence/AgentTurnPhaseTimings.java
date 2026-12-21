package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import org.springframework.jdbc.core.JdbcTemplate;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Optional;

/**
 * Trace-only persistence operations for {@code ma_turn.phase_timings_json} and sanitized
 * Turn diagnostics reads. Never modifies Turn status, version, digests, or journal state.
 */
final class AgentTurnPhaseTimings {
    private static final int BATCH_SIZE = 200;
    private static final int MAX_MERGE_ATTEMPTS = 3;

    private final JdbcTemplate jdbc;
    private final boolean persistenceEnabled;

    AgentTurnPhaseTimings(JdbcTemplate jdbc) {
        this(jdbc, true);
    }

    AgentTurnPhaseTimings(JdbcTemplate jdbc, boolean persistenceEnabled) {
        this.jdbc = Objects.requireNonNull(jdbc, "jdbc is required");
        this.persistenceEnabled = persistenceEnabled;
    }

    void mergeTurnPhaseTimings(String tenantId, String sessionId, String turnId,
            TurnPhaseTimings delta) {
        if (!persistenceEnabled
                || tenantId == null || tenantId.isBlank()
                || sessionId == null || sessionId.isBlank()
                || turnId == null || turnId.isBlank()
                || delta == null || delta.isEmpty()) {
            return;
        }
        // Compare-and-set without a transaction: a Turn's first write is one autocommit UPDATE.
        String currentJson = null;
        for (int attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt++) {
            TurnPhaseTimings existing = TurnPhaseTimings.parseOrNull(currentJson);
            String nextJson = (existing == null ? delta : existing.merge(delta)).toJson();
            if (Objects.equals(currentJson, nextJson)) {
                return;
            }
            int updated = currentJson == null
                    ? jdbc.update("UPDATE ma_turn SET phase_timings_json = ? WHERE tenant_id = ?"
                                    + " AND session_id = ? AND turn_id = ? AND phase_timings_json IS NULL",
                            nextJson, tenantId, sessionId, turnId)
                    : jdbc.update("UPDATE ma_turn SET phase_timings_json = ? WHERE tenant_id = ?"
                                    + " AND session_id = ? AND turn_id = ? AND phase_timings_json = ?",
                            nextJson, tenantId, sessionId, turnId, currentJson);
            if (updated > 0) {
                return;
            }
            List<String> rows = jdbc.query(
                    "SELECT phase_timings_json FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                            + " AND turn_id = ?",
                    (rs, rowNum) -> rs.getString(1),
                    tenantId, sessionId, turnId);
            if (rows.isEmpty()) {
                return;
            }
            currentJson = rows.getFirst();
        }
    }

    Optional<TurnPhaseDiagnostics> findTurnPhaseDiagnostics(
            String tenantId, String sessionId, String turnId) {
        if (tenantId == null || tenantId.isBlank()
                || sessionId == null || sessionId.isBlank()
                || turnId == null || turnId.isBlank()) {
            return Optional.empty();
        }
        List<TurnPhaseDiagnostics> rows = jdbc.query(
                "SELECT " + diagnosticsSelectColumns() + " FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                this::mapRow,
                tenantId, sessionId, turnId);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    List<TurnPhaseDiagnostics> listTurnPhaseDiagnostics(String tenantId, String sessionId) {
        if (tenantId == null || tenantId.isBlank() || sessionId == null || sessionId.isBlank()) {
            return List.of();
        }
        return jdbc.query(
                "SELECT " + diagnosticsSelectColumns() + " FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY gmt_create ASC, turn_id ASC",
                this::mapRow,
                tenantId, sessionId);
    }

    List<TurnPhaseDiagnostics> findTurnPhaseDiagnosticsByPromptIds(
            String tenantId, String sessionId, Collection<String> promptIds) {
        if (tenantId == null || tenantId.isBlank()
                || sessionId == null || sessionId.isBlank()
                || promptIds == null || promptIds.isEmpty()) {
            return List.of();
        }
        List<String> unique = new ArrayList<>();
        LinkedHashSet<String> seen = new LinkedHashSet<>();
        for (String promptId : promptIds) {
            if (promptId != null && !promptId.isBlank() && seen.add(promptId)) {
                unique.add(promptId);
            }
        }
        if (unique.isEmpty()) {
            return List.of();
        }
        List<TurnPhaseDiagnostics> results = new ArrayList<>(unique.size());
        for (int start = 0; start < unique.size(); start += BATCH_SIZE) {
            List<String> chunk = unique.subList(start, Math.min(start + BATCH_SIZE, unique.size()));
            String placeholders = String.join(", ", Collections.nCopies(chunk.size(), "?"));
            Object[] args = new Object[chunk.size() + 2];
            args[0] = tenantId;
            args[1] = sessionId;
            for (int i = 0; i < chunk.size(); i++) {
                args[i + 2] = chunk.get(i);
            }
            results.addAll(jdbc.query(
                    "SELECT " + diagnosticsSelectColumns() + " FROM ma_turn"
                            + " WHERE tenant_id = ? AND session_id = ? AND prompt_id IN ("
                            + placeholders + ") ORDER BY gmt_create ASC, turn_id ASC",
                    this::mapRow,
                    args));
        }
        return List.copyOf(results);
    }

    private String diagnosticsSelectColumns() {
        return persistenceEnabled
                ? "turn_id, prompt_id, phase_timings_json, traceparent"
                : "turn_id, prompt_id, traceparent";
    }

    private TurnPhaseDiagnostics mapRow(ResultSet rs, int rowNum) throws SQLException {
        return new TurnPhaseDiagnostics(
                rs.getString("turn_id"),
                rs.getString("prompt_id"),
                persistenceEnabled ? TurnPhaseTimings.parseOrNull(rs.getString("phase_timings_json")) : null,
                TraceContext.extractTraceId(rs.getString("traceparent")));
    }
}
