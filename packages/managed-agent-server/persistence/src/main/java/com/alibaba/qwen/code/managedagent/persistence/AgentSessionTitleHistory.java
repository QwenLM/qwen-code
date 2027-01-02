package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionTitleHistory;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Pattern;

/**
 * Persists and queries bounded, deduplicated displaced session titles in
 * {@code ma_session_title_history} while preserving the earliest {@code prompt}
 * entry.
 */
final class AgentSessionTitleHistory {
    static final int MAX_ENTRIES = 20;
    private static final int MAX_TITLE_CHARS = 512;
    private static final int MAX_OPENING_PROMPT_CHARS = 1024;

    private AgentSessionTitleHistory() {
    }

    static String promptFromInput(List<Map<String, Object>> input) {
        if (input == null) {
            return null;
        }
        for (Map<String, Object> block : input) {
            if (block.get("text") instanceof String value && !value.isBlank()) {
                return truncateChars(value, MAX_OPENING_PROMPT_CHARS);
            }
        }
        return null;
    }

    /**
     * Records the displaced title (or immutable opening prompt) into
     * {@code ma_session_title_history} and updates {@code ma_session.title} and
     * {@code title_source} in the caller's transaction.
     */
    static void recordAndApplyRename(
            JdbcTemplate jdbc,
            String tenantId,
            String sessionId,
            String nextTitle,
            String nextSource,
            String harnessBootId,
            long nowMs) {
        recordDisplacedBeforeUpdate(jdbc, tenantId, sessionId, nextTitle, nowMs);
        String resolvedSource = normalizeSource(nextSource, "manual");
        jdbc.update(
                "UPDATE ma_session SET title = ?, title_source = ?, title_updated_at = ?,"
                        + " harness_boot_id = COALESCE(harness_boot_id, ?),"
                        + " version = version + 1, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                nextTitle, resolvedSource, nowMs, harnessBootId, nowMs, tenantId, sessionId);
    }

    /**
     * Records any displaced title and activates an importing session with its
     * resolved title, source, preview, and captured opening prompt.
     */
    static void recordAndApplyImportCompletion(
            JdbcTemplate jdbc,
            String tenantId,
            String sessionId,
            String finalTitle,
            String rawTitleSource,
            String preview,
            String openingPrompt,
            long nowMs) {
        recordDisplacedBeforeUpdate(jdbc, tenantId, sessionId, finalTitle, nowMs);
        String resolvedSource = normalizeSource(rawTitleSource, "manual");
        jdbc.update(
                "UPDATE ma_session SET status = 'ACTIVE', title = ?, title_source = ?,"
                        + " title_updated_at = ?, preview = ?, preview_revision = 0,"
                        + " opening_prompt = COALESCE(opening_prompt, ?),"
                        + " gmt_modified = ?, version = version + 1"
                        + " WHERE tenant_id = ? AND session_id = ? AND status = 'IMPORTING'",
                finalTitle, resolvedSource, nowMs, preview, openingPrompt,
                nowMs, tenantId, sessionId);
    }

    /**
     * Captures the currently stored title (or immutable opening prompt if no explicit
     * title existed yet) before an external update overwrites {@code ma_session.title}.
     */
    static void recordDisplacedBeforeUpdate(
            JdbcTemplate jdbc,
            String tenantId,
            String sessionId,
            String nextTitle,
            long fallbackNowMs) {
        if (nextTitle == null || nextTitle.isBlank()) {
            return;
        }
        String normalizedNext = nextTitle.trim();
        deleteHistoryTitle(jdbc, tenantId, sessionId, normalizedNext);
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT title, title_source, title_updated_at, opening_prompt, gmt_create, gmt_modified"
                        + " FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                tenantId, sessionId);
        if (rows.isEmpty()) {
            return;
        }
        Map<String, Object> row = rows.getFirst();
        String existingTitle = stringOrNull(row.get("title"));
        String existingSource = stringOrNull(row.get("title_source"));
        Long titleUpdatedAt = nullableLong(row.get("title_updated_at"));
        String openingPrompt = stringOrNull(row.get("opening_prompt"));
        long createdMs = longOr(row.get("gmt_create"), fallbackNowMs);
        long modifiedMs = longOr(row.get("gmt_modified"), createdMs);

        String displacedTitle;
        String displacedSource;
        long displacedAtMs;
        if (existingTitle != null && !existingTitle.isBlank()) {
            displacedTitle = existingTitle.trim();
            displacedSource = normalizeSource(existingSource, "manual");
            displacedAtMs = titleUpdatedAt != null ? titleUpdatedAt : modifiedMs;
            if (openingPrompt != null && !openingPrompt.isBlank()) {
                String promptTitle = openingPrompt.trim();
                if (!promptTitle.equals(displacedTitle)
                        && !promptTitle.equals(normalizedNext)
                        && !hasHistory(jdbc, tenantId, sessionId)) {
                    appendHistoryEntry(jdbc, tenantId, sessionId, promptTitle, "prompt", createdMs);
                }
            }
        } else if (openingPrompt != null && !openingPrompt.isBlank()) {
            displacedTitle = openingPrompt.trim();
            displacedSource = "prompt";
            displacedAtMs = createdMs;
        } else {
            return;
        }

        if (displacedTitle.equals(normalizedNext)) {
            return;
        }
        appendHistoryEntry(jdbc, tenantId, sessionId, displacedTitle, displacedSource, displacedAtMs);
    }

    /**
     * Reads current title and newest-first displaced title history for a session,
     * synthesizing the initial {@code prompt} entry from the immutable opening prompt
     * when a pre-existing renamed session has no history rows yet.
     */
    static Optional<SessionTitleHistory> read(
            JdbcTemplate jdbc, String tenantId, String sessionId) {
        List<Map<String, Object>> sessions = jdbc.queryForList(
                "SELECT title, title_source, title_updated_at, opening_prompt, gmt_create, gmt_modified"
                        + " FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                        + " AND session_kind = 'PUBLIC'",
                tenantId, sessionId);
        if (sessions.isEmpty()) {
            return Optional.empty();
        }
        Map<String, Object> row = sessions.getFirst();
        String title = stringOrNull(row.get("title"));
        String titleSource = stringOrNull(row.get("title_source"));
        Long titleUpdatedAt = nullableLong(row.get("title_updated_at"));
        String openingPrompt = stringOrNull(row.get("opening_prompt"));
        long createdMs = longOr(row.get("gmt_create"), 0L);
        long modifiedMs = longOr(row.get("gmt_modified"), createdMs);

        SessionTitleHistory.Entry current = null;
        if (title != null && !title.isBlank()) {
            current = new SessionTitleHistory.Entry(
                    truncateChars(title.trim(), MAX_TITLE_CHARS),
                    normalizeSource(titleSource, "manual"),
                    Instant.ofEpochMilli(titleUpdatedAt != null ? titleUpdatedAt : modifiedMs));
        } else if (openingPrompt != null && !openingPrompt.isBlank()) {
            current = new SessionTitleHistory.Entry(
                    truncateChars(openingPrompt.trim(), MAX_TITLE_CHARS),
                    "prompt",
                    Instant.ofEpochMilli(createdMs));
        }

        List<SessionTitleHistory.Entry> history = jdbc.query(
                "SELECT title, title_source, recorded_at FROM ma_session_title_history"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY ordinal DESC",
                (rs, idx) -> new SessionTitleHistory.Entry(
                        truncateChars(rs.getString("title"), MAX_TITLE_CHARS),
                        normalizeSource(rs.getString("title_source"), "manual"),
                        Instant.ofEpochMilli(rs.getLong("recorded_at"))),
                tenantId, sessionId);

        if (history.isEmpty()
                && title != null && !title.isBlank()
                && openingPrompt != null && !openingPrompt.isBlank()
                && !title.trim().equals(openingPrompt.trim())) {
            history = List.of(new SessionTitleHistory.Entry(
                    truncateChars(openingPrompt.trim(), MAX_TITLE_CHARS),
                    "prompt",
                    Instant.ofEpochMilli(createdMs)));
        }

        return Optional.of(new SessionTitleHistory(sessionId, current, history));
    }

    /**
     * Picks the newest matching historical title (or immutable opening prompt fallback)
     * for a session whose former title matched a search query.
     */
    static Optional<String> findNewestMatchingFormerTitle(
            JdbcTemplate jdbc,
            String tenantId,
            String sessionId,
            String currentTitle,
            String openingPrompt,
            String query,
            int timeoutSeconds) {
        Pattern pattern = Pattern.compile(Pattern.quote(query),
                Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
        List<String> titles = jdbc.query(
                "SELECT title FROM ma_session_title_history"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY ordinal DESC",
                ToolPublicationRetentionStore.boundedParameters(
                        jdbc, timeoutSeconds, tenantId, sessionId),
                (rs, idx) -> rs.getString("title"));
        String trimmedCurrent = currentTitle == null ? "" : currentTitle.trim();
        for (String candidate : titles) {
            if (candidate == null || candidate.isBlank()) {
                continue;
            }
            if (candidate.trim().equals(trimmedCurrent)) {
                continue;
            }
            if (pattern.matcher(candidate).find()) {
                return Optional.of(candidate);
            }
        }
        if (openingPrompt != null && !openingPrompt.isBlank()
                && !trimmedCurrent.isEmpty()
                && !openingPrompt.trim().equals(trimmedCurrent)
                && pattern.matcher(openingPrompt).find()) {
            return Optional.of(openingPrompt.trim());
        }
        return Optional.empty();
    }

    private static void deleteHistoryTitle(
            JdbcTemplate jdbc, String tenantId, String sessionId, String title) {
        jdbc.update(
                "DELETE FROM ma_session_title_history"
                        + " WHERE tenant_id = ? AND session_id = ? AND title = ?",
                tenantId, sessionId, truncateChars(title, MAX_TITLE_CHARS));
    }

    private static boolean hasHistory(
            JdbcTemplate jdbc, String tenantId, String sessionId) {
        return !jdbc.queryForList(
                "SELECT ordinal FROM ma_session_title_history"
                        + " WHERE tenant_id = ? AND session_id = ? LIMIT 1",
                Integer.class, tenantId, sessionId).isEmpty();
    }

    private static void appendHistoryEntry(
            JdbcTemplate jdbc,
            String tenantId,
            String sessionId,
            String title,
            String source,
            long recordedAtMs) {
        String boundedTitle = truncateChars(title, MAX_TITLE_CHARS);
        List<HistoryRow> existing = jdbc.query(
                "SELECT ordinal, title, title_source FROM ma_session_title_history"
                        + " WHERE tenant_id = ? AND session_id = ? ORDER BY ordinal ASC",
                (rs, idx) -> new HistoryRow(
                        rs.getInt("ordinal"),
                        rs.getString("title"),
                        rs.getString("title_source")),
                tenantId, sessionId);
        if (!existing.isEmpty()) {
            HistoryRow last = existing.getLast();
            if (boundedTitle.equals(last.title()) && source.equals(last.source())) {
                return;
            }
        }
        int nextOrdinal = existing.isEmpty() ? 1 : existing.getLast().ordinal() + 1;
        jdbc.update(
                "INSERT INTO ma_session_title_history"
                        + " (tenant_id, session_id, ordinal, title, title_source, recorded_at)"
                        + " VALUES (?, ?, ?, ?, ?, ?)",
                tenantId, sessionId, nextOrdinal, boundedTitle, source, Math.max(0L, recordedAtMs));

        if (existing.size() + 1 > MAX_ENTRIES) {
            pruneExcess(jdbc, tenantId, sessionId, existing, nextOrdinal, source);
        }
    }

    private static void pruneExcess(
            JdbcTemplate jdbc,
            String tenantId,
            String sessionId,
            List<HistoryRow> previous,
            int insertedOrdinal,
            String insertedSource) {
        List<HistoryRow> all = new ArrayList<>(previous.size() + 1);
        all.addAll(previous);
        all.add(new HistoryRow(insertedOrdinal, "", insertedSource));
        int pinnedOrdinal = -1;
        for (HistoryRow row : all) {
            if ("prompt".equals(row.source())) {
                pinnedOrdinal = row.ordinal();
                break;
            }
        }
        int toRemove = all.size() - MAX_ENTRIES;
        for (HistoryRow row : all) {
            if (toRemove <= 0) {
                break;
            }
            if (row.ordinal() == pinnedOrdinal) {
                continue;
            }
            jdbc.update(
                    "DELETE FROM ma_session_title_history"
                            + " WHERE tenant_id = ? AND session_id = ? AND ordinal = ?",
                    tenantId, sessionId, row.ordinal());
            toRemove--;
        }
    }

    static String normalizeSource(String raw, String fallback) {
        if ("prompt".equals(raw) || "auto".equals(raw) || "manual".equals(raw)) {
            return raw;
        }
        return fallback;
    }

    private static String truncateChars(String value, int maxChars) {
        if (value.length() <= maxChars) {
            return value;
        }
        int end = maxChars;
        if (Character.isHighSurrogate(value.charAt(end - 1))) {
            end--;
        }
        return value.substring(0, end);
    }

    private static String stringOrNull(Object value) {
        return value instanceof String s ? s : null;
    }

    private static long longOr(Object value, long fallback) {
        return value instanceof Number n ? n.longValue() : fallback;
    }

    private static Long nullableLong(Object value) {
        return value instanceof Number n ? n.longValue() : null;
    }

    private record HistoryRow(int ordinal, String title, String source) {
    }
}
