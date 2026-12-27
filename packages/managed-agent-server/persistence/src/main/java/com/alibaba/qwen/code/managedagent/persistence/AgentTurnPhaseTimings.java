package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnosticsPage;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import org.springframework.jdbc.core.JdbcTemplate;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;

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
                "SELECT turn_id, prompt_id, phase_timings_json, traceparent FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                AgentTurnPhaseTimings::mapRow,
                tenantId, sessionId, turnId);
        for (TurnPhaseDiagnostics row : rows) {
            if (turnId.equals(row.turnId())) {
                return Optional.of(row);
            }
        }
        return Optional.empty();
    }

    List<TurnPhaseDiagnostics> listTurnPhaseDiagnostics(String tenantId, String sessionId) {
        if (tenantId == null || tenantId.isBlank() || sessionId == null || sessionId.isBlank()) {
            return List.of();
        }
        return jdbc.query(
                "SELECT turn_id, prompt_id, phase_timings_json, traceparent FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY gmt_create ASC, turn_id ASC",
                AgentTurnPhaseTimings::mapRow,
                tenantId, sessionId);
    }

    Optional<TurnPhaseDiagnosticsPage> listTurnPhaseDiagnosticsPage(
            String tenantId, String sessionId, String afterTurnId, int limit) {
        if (limit < 1) {
            return Optional.of(new TurnPhaseDiagnosticsPage(List.of(), false));
        }
        if (tenantId == null || tenantId.isBlank() || sessionId == null || sessionId.isBlank()) {
            return afterTurnId == null
                    ? Optional.of(new TurnPhaseDiagnosticsPage(List.of(), false))
                    : Optional.empty();
        }
        int fetchLimit = limit == Integer.MAX_VALUE ? Integer.MAX_VALUE : limit + 1;
        List<TurnPhaseDiagnostics> rows;
        if (afterTurnId == null) {
            rows = jdbc.query(
                    "SELECT turn_id, prompt_id, phase_timings_json, traceparent FROM ma_turn"
                            + " WHERE tenant_id = ? AND session_id = ?"
                            + " ORDER BY gmt_create ASC, turn_id ASC LIMIT ?",
                    AgentTurnPhaseTimings::mapRow,
                    tenantId, sessionId, fetchLimit);
        } else {
            if (afterTurnId.isBlank()) {
                return Optional.empty();
            }
            Anchor anchor = findCursorAnchor(tenantId, sessionId, afterTurnId);
            if (anchor == null) {
                return Optional.empty();
            }
            rows = jdbc.query(
                    "SELECT turn_id, prompt_id, phase_timings_json, traceparent FROM ma_turn"
                            + " WHERE tenant_id = ? AND session_id = ?"
                            + " AND (gmt_create > ? OR (gmt_create = ? AND turn_id > ?))"
                            + " ORDER BY gmt_create ASC, turn_id ASC LIMIT ?",
                    AgentTurnPhaseTimings::mapRow,
                    tenantId, sessionId, anchor.createdAt(), anchor.createdAt(), anchor.turnId(),
                    fetchLimit);
        }
        boolean hasMore = rows.size() > limit;
        List<TurnPhaseDiagnostics> page = hasMore
                ? List.copyOf(rows.subList(0, limit))
                : List.copyOf(rows);
        return Optional.of(new TurnPhaseDiagnosticsPage(page, hasMore));
    }

    List<TurnPhaseDiagnostics> findTurnPhaseDiagnosticsByTurnIds(
            String tenantId, String sessionId, Collection<String> turnIds) {
        if (tenantId == null || tenantId.isBlank()
                || sessionId == null || sessionId.isBlank()
                || turnIds == null || turnIds.isEmpty()) {
            return List.of();
        }
        List<String> unique = new ArrayList<>();
        LinkedHashSet<String> seen = new LinkedHashSet<>();
        for (String turnId : turnIds) {
            if (turnId != null && !turnId.isBlank() && seen.add(turnId)) {
                unique.add(turnId);
            }
        }
        if (unique.isEmpty()) {
            return List.of();
        }
        List<OrderedDiagnostics> results = new ArrayList<>(unique.size());
        Set<String> matchedTurnIds = new HashSet<>();
        for (int start = 0; start < unique.size(); start += BATCH_SIZE) {
            List<String> chunk = unique.subList(start, Math.min(start + BATCH_SIZE, unique.size()));
            String placeholders = String.join(", ", Collections.nCopies(chunk.size(), "?"));
            Object[] args = new Object[chunk.size() + 2];
            args[0] = tenantId;
            args[1] = sessionId;
            for (int i = 0; i < chunk.size(); i++) {
                args[i + 2] = chunk.get(i);
            }
            List<OrderedDiagnostics> chunkRows = jdbc.query(
                    "SELECT gmt_create, turn_id, prompt_id, phase_timings_json, traceparent"
                            + " FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                            + " AND turn_id IN (" + placeholders + ")"
                            + " ORDER BY gmt_create ASC, turn_id ASC",
                    AgentTurnPhaseTimings::mapOrderedRow,
                    args);
            for (OrderedDiagnostics row : chunkRows) {
                String matchedId = row.diagnostics().turnId();
                if (seen.contains(matchedId) && matchedTurnIds.add(matchedId)) {
                    results.add(row);
                }
            }
        }
        if (unique.size() > BATCH_SIZE && results.size() > 1) {
            results.sort(Comparator.comparingLong(OrderedDiagnostics::createdAt)
                    .thenComparing(row -> row.diagnostics().turnId()));
        }
        List<TurnPhaseDiagnostics> projected = new ArrayList<>(results.size());
        for (OrderedDiagnostics row : results) {
            projected.add(row.diagnostics());
        }
        return List.copyOf(projected);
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
        Set<String> matchedPromptIds = new HashSet<>();
        for (int start = 0; start < unique.size(); start += BATCH_SIZE) {
            List<String> chunk = unique.subList(start, Math.min(start + BATCH_SIZE, unique.size()));
            String placeholders = String.join(", ", Collections.nCopies(chunk.size(), "?"));
            Object[] args = new Object[chunk.size() + 2];
            args[0] = tenantId;
            args[1] = sessionId;
            for (int i = 0; i < chunk.size(); i++) {
                args[i + 2] = chunk.get(i);
            }
            List<TurnPhaseDiagnostics> chunkRows = jdbc.query(
                    "SELECT turn_id, prompt_id, phase_timings_json, traceparent FROM ma_turn"
                            + " WHERE tenant_id = ? AND session_id = ? AND prompt_id IN ("
                            + placeholders + ") ORDER BY gmt_create ASC, turn_id ASC",
                    AgentTurnPhaseTimings::mapRow,
                    args);
            for (TurnPhaseDiagnostics row : chunkRows) {
                if (seen.contains(row.promptId()) && matchedPromptIds.add(row.promptId())) {
                    results.add(row);
                }
            }
        }
        return List.copyOf(results);
    }

    private Anchor findCursorAnchor(String tenantId, String sessionId, String afterTurnId) {
        List<Anchor> anchors = jdbc.query(
                "SELECT gmt_create, turn_id FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                (rs, rowNum) -> new Anchor(rs.getLong("gmt_create"), rs.getString("turn_id")),
                tenantId, sessionId, afterTurnId);
        for (Anchor anchor : anchors) {
            // Filter exact equality so PAD SPACE binary collations never fold trailing spaces.
            if (afterTurnId.equals(anchor.turnId())) {
                return anchor;
            }
        }
        return null;
    }

    private static OrderedDiagnostics mapOrderedRow(ResultSet rs, int rowNum) throws SQLException {
        return new OrderedDiagnostics(rs.getLong("gmt_create"), mapRow(rs, rowNum));
    }

    private static TurnPhaseDiagnostics mapRow(ResultSet rs, int rowNum) throws SQLException {
        return new TurnPhaseDiagnostics(
                rs.getString("turn_id"),
                rs.getString("prompt_id"),
                TurnPhaseTimings.parseOrNull(rs.getString("phase_timings_json")),
                TraceContext.extractTraceId(rs.getString("traceparent")));
    }

    private record Anchor(long createdAt, String turnId) {
    }

    private record OrderedDiagnostics(long createdAt, TurnPhaseDiagnostics diagnostics) {
    }
}
