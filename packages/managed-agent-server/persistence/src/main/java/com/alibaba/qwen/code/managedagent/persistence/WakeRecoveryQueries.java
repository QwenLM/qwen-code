package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.PendingPage;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.WakeCursor;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Indexed three-branch wake discovery, terminal cleanup, and fenced deferral queries.
 */
final class WakeRecoveryQueries {
    static final String UNOWNED = " (h.state = 'SEALED' OR (h.state = 'ACTIVE' AND (h.writer_lease_until IS NULL OR "
            + HeadLiveness.writerLapsed("h") + "))) ";

    private static final int MAX_SUSPECT_BOOTS = 64;
    private static final int MAX_SQL_EXCLUDED_KEYS = 64;
    private static final String SELECT_COLUMNS =
            "SELECT h.tenant_id, h.workspace_id, h.session_id, h.journal_revision,"
                    + " h.committed_sequence, h.compacted_through_revision, s.parent_session_id,"
                    + " s.parent_child_run_id, h.wake_seal_revision, h.wake_retry_at"
                    + " FROM ma_session_head h JOIN ma_session s ON"
                    + " s.tenant_id = h.tenant_id AND s.session_id = h.session_id"
                    + " WHERE h.head_kind = 'MANAGED_SESSION'"
                    + " AND h.is_wake_scan_pending = TRUE"
                    + " AND h.compacted_through_revision = 0"
                    + " AND h.is_wake_pending = ?";
    private static final String SESSION_FILTER =
            " AND s.session_kind = 'PUBLIC' AND s.status = 'ACTIVE' AND s.retired_at IS NULL"
                    + " AND h.workspace_id = COALESCE(s.workspace_id, ?)"
                    + " ORDER BY h.wake_retry_at, h.tenant_id, h.harness_session_id LIMIT ?";
    private static final Comparator<TimedCandidate> TIMED_ORDER = Comparator
            .comparingLong(TimedCandidate::wakeRetryAt)
            .thenComparing(row -> row.candidate().tenantId())
            .thenComparing(row -> row.candidate().sessionId());

    private record TimedCandidate(Candidate candidate, boolean hinted, long wakeRetryAt) {}

    private record SuspectBoots(List<String> expired, List<BootEpoch> bumped) {
        boolean isEmpty() {
            return expired.isEmpty() && bumped.isEmpty();
        }
    }

    private record BootEpoch(String bootId, long leaseEpoch) {}

    private WakeRecoveryQueries() {}

    static PendingPage findPendingPage(JdbcTemplate jdbc, String defaultWorkspace, int limit,
            Set<String> excludedKeys, Set<String> saturatedTenants, WakeCursor after) {
        if (limit <= 0) {
            return new PendingPage(List.of(), null);
        }
        Set<String> excluded = excludedKeys == null ? Set.of() : excludedKeys;
        Set<String> saturated = saturatedTenants == null ? Set.of() : saturatedTenants;
        SuspectBoots boots = findSuspectBoots(jdbc);
        List<TimedCandidate> selected = new ArrayList<>(limit);
        if (after == null || after.hinted()) {
            selected.addAll(findTier(jdbc, defaultWorkspace, limit, true, excluded, saturated, after, boots));
        }
        if (selected.size() < limit) {
            WakeCursor unhintedAfter = after != null && !after.hinted() ? after : null;
            int remaining = limit - selected.size();
            for (TimedCandidate row : findTier(
                    jdbc, defaultWorkspace, remaining, false, excluded, saturated, unhintedAfter, boots)) {
                if (selected.stream().noneMatch(existing -> sameSession(existing.candidate(), row.candidate()))) {
                    selected.add(row);
                }
            }
        }
        if (selected.isEmpty()) {
            return new PendingPage(List.of(), null);
        }
        TimedCandidate last = selected.getLast();
        WakeCursor next = new WakeCursor(last.hinted(), last.wakeRetryAt(),
                last.candidate().tenantId(), last.candidate().sessionId());
        return new PendingPage(selected.stream().map(TimedCandidate::candidate).toList(), next);
    }

    private static List<TimedCandidate> findTier(JdbcTemplate jdbc, String defaultWorkspace, int limit,
            boolean hinted, Set<String> excludedKeys, Set<String> saturatedTenants,
            WakeCursor after, SuspectBoots boots) {
        Map<String, TimedCandidate> merged = new LinkedHashMap<>();
        collectBranch(merged, queryBranch(jdbc, defaultWorkspace, limit, hinted,
                " AND h.state = 'SEALED' AND h.wake_retry_at <= " + ManagedSchemaTime.SQL_NOW,
                List.of(), excludedKeys, saturatedTenants, after));
        collectBranch(merged, queryBranch(jdbc, defaultWorkspace, limit, hinted,
                " AND h.state = 'ACTIVE' AND (h.writer_lease_until IS NULL OR h.writer_lease_until <= "
                        + ManagedSchemaTime.SQL_NOW + ") AND h.wake_retry_at <= " + ManagedSchemaTime.SQL_NOW,
                List.of(), excludedKeys, saturatedTenants, after));
        if (!boots.isEmpty()) {
            String bootLapsedPredicate = " AND h.writer_boot_epoch IS NOT NULL AND h.wake_retry_at <= "
                    + ManagedSchemaTime.SQL_NOW + " AND NOT " + HeadLiveness.bootLive("h");
            if (!boots.expired().isEmpty()) {
                String placeholders = String.join(",", Collections.nCopies(boots.expired().size(), "?"));
                collectBranch(merged, queryBranch(jdbc, defaultWorkspace, limit, hinted,
                        " AND h.state = 'ACTIVE' AND h.writer_id IN (" + placeholders + ")" + bootLapsedPredicate,
                        boots.expired(), excludedKeys, saturatedTenants, after));
            }
            if (!boots.bumped().isEmpty()) {
                List<Object> branchArgs = new ArrayList<>(boots.bumped().size() * 2);
                StringBuilder condition = new StringBuilder(" AND h.state = 'ACTIVE' AND (");
                for (int i = 0; i < boots.bumped().size(); i++) {
                    if (i > 0) {
                        condition.append(" OR ");
                    }
                    BootEpoch boot = boots.bumped().get(i);
                    condition.append("(h.writer_id = ? AND h.writer_boot_epoch <> ?)");
                    branchArgs.add(boot.bootId());
                    branchArgs.add(boot.leaseEpoch());
                }
                condition.append(')').append(bootLapsedPredicate);
                collectBranch(merged, queryBranch(jdbc, defaultWorkspace, limit, hinted,
                        condition.toString(), branchArgs, excludedKeys, saturatedTenants, after));
            }
        }
        if (merged.size() <= 1) {
            return new ArrayList<>(merged.values());
        }
        List<TimedCandidate> sorted = new ArrayList<>(merged.values());
        sorted.sort(TIMED_ORDER);
        return sorted.size() <= limit ? sorted : sorted.subList(0, limit);
    }

    private static List<TimedCandidate> queryBranch(JdbcTemplate jdbc, String defaultWorkspace, int limit,
            boolean hinted, String branchCondition, List<?> branchArgs, Set<String> excludedKeys,
            Set<String> saturatedTenants, WakeCursor after) {
        StringBuilder sql = new StringBuilder(SELECT_COLUMNS).append(branchCondition);
        List<Object> args = new ArrayList<>();
        args.add(hinted);
        args.addAll(branchArgs);
        if (after != null) {
            // MySQL 8.4 filters a row-value comparison after scanning the preceding keys.
            sql.append(" AND (h.wake_retry_at > ? OR (h.wake_retry_at = ? AND (h.tenant_id > ?"
                    + " OR (h.tenant_id = ? AND h.harness_session_id > ?))))");
            args.add(after.wakeRetryAt());
            args.add(after.wakeRetryAt());
            args.add(after.tenantId());
            args.add(after.tenantId());
            args.add(after.sessionId());
        }
        if (!saturatedTenants.isEmpty()) {
            sql.append(" AND h.tenant_id NOT IN (")
                    .append(String.join(",", Collections.nCopies(saturatedTenants.size(), "?")))
                    .append(')');
            args.addAll(saturatedTenants);
        }
        int excludedAdded = 0;
        for (String key : excludedKeys) {
            if (excludedAdded >= MAX_SQL_EXCLUDED_KEYS) {
                break;
            }
            int separator = key.indexOf('\0');
            if (separator > 0 && separator < key.length() - 1) {
                sql.append(" AND NOT (h.tenant_id = ? AND h.harness_session_id = ?)");
                args.add(key.substring(0, separator));
                args.add(key.substring(separator + 1));
                excludedAdded++;
            }
        }
        sql.append(SESSION_FILTER);
        args.add(defaultWorkspace);
        args.add(limit);
        return jdbc.query(sql.toString(), (row, index) -> mapCandidate(row, hinted), args.toArray());
    }

    private static SuspectBoots findSuspectBoots(JdbcTemplate jdbc) {
        List<String> expired = new ArrayList<>();
        List<BootEpoch> bumped = new ArrayList<>();
        jdbc.query("SELECT boot_id, lease_epoch, CASE WHEN lease_until <= " + ManagedSchemaTime.SQL_NOW
                        + " THEN 1 ELSE 0 END AS lapsed FROM ma_harness_boot"
                        + " WHERE lease_until <= " + ManagedSchemaTime.SQL_NOW + " OR lease_epoch > 1"
                        + " ORDER BY lapsed DESC, lease_until ASC, boot_id ASC LIMIT ?",
                row -> {
                    String bootId = row.getString("boot_id");
                    long leaseEpoch = row.getLong("lease_epoch");
                    if (row.getInt("lapsed") == 1) {
                        expired.add(bootId);
                    } else {
                        bumped.add(new BootEpoch(bootId, leaseEpoch));
                    }
                },
                MAX_SUSPECT_BOOTS);
        return new SuspectBoots(expired, bumped);
    }

    private static TimedCandidate mapCandidate(ResultSet row, boolean hinted) throws SQLException {
        long journalRevision = row.getLong("journal_revision");
        long sealRevision = row.getLong("wake_seal_revision");
        boolean stamped = !row.wasNull() && sealRevision == journalRevision;
        Candidate candidate = new Candidate(
                row.getString("tenant_id"),
                row.getString("workspace_id"),
                row.getString("session_id"),
                journalRevision,
                row.getLong("committed_sequence"),
                row.getLong("compacted_through_revision"),
                row.getString("parent_session_id"),
                row.getString("parent_child_run_id"),
                stamped);
        return new TimedCandidate(candidate, hinted, row.getLong("wake_retry_at"));
    }

    private static void collectBranch(Map<String, TimedCandidate> merged, List<TimedCandidate> rows) {
        for (TimedCandidate row : rows) {
            merged.putIfAbsent(sessionKey(row.candidate()), row);
        }
    }

    static int clearWakeIfArchived(JdbcTemplate jdbc, boolean archive, String tenantId, String sessionId, long now) {
        return archive ? clearWakeOnTerminalSession(jdbc, tenantId, sessionId, now) : 0;
    }

    static int clearWakeOnTerminalSession(JdbcTemplate jdbc, String tenantId, String sessionId, long now) {
        return jdbc.update("UPDATE ma_session_head"
                        + " SET is_wake_pending = 0, wake_head_revision = journal_revision, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND harness_session_id = ?"
                        + " AND head_kind = 'MANAGED_SESSION' AND is_wake_scan_pending = 1",
                now, tenantId, sessionId);
    }

    static int clearWakeOnClosedWorkspaceSessions(
            JdbcTemplate jdbc, String tenantId, String workspaceId, long now) {
        return jdbc.update("UPDATE ma_session_head"
                        + " SET is_wake_pending = 0, wake_head_revision = journal_revision, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND head_kind = 'MANAGED_SESSION' AND is_wake_scan_pending = 1"
                        + " AND EXISTS (SELECT 1 FROM ma_session s"
                        + " WHERE s.tenant_id = ma_session_head.tenant_id"
                        + " AND s.session_id = ma_session_head.session_id"
                        + " AND s.workspace_id = ? AND s.status = 'CLOSED')",
                now, tenantId, workspaceId);
    }

    static boolean deferUntil(JdbcTemplate jdbc, TransactionTemplate transactions,
            Candidate candidate, long wakeAtMillis) {
        if (wakeAtMillis <= 0L) {
            return false;
        }
        String scopeKey = ManagedSessionStore.sessionScopeKey(candidate.tenantId(), candidate.sessionId());
        return Boolean.TRUE.equals(transactions.execute(status -> {
            var session = jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                            + " AND session_kind = 'PUBLIC' AND status = 'ACTIVE' AND retired_at IS NULL"
                            + " AND (workspace_id IS NULL OR workspace_id = ?) FOR UPDATE",
                    String.class, candidate.tenantId(), candidate.sessionId(), candidate.workspaceId());
            if (session.isEmpty()
                    || ManagedConfigStore.blocked(jdbc, candidate.tenantId(), candidate.sessionId())
                    || JdbcRuntimeStageStore.hasWakeWorthyRow(jdbc, scopeKey)) {
                return false;
            }
            return jdbc.update("UPDATE ma_session_head h"
                            + " SET is_wake_pending = TRUE, wake_retry_at = ?, gmt_modified = "
                            + ManagedSchemaTime.SQL_NOW
                            + " WHERE h.tenant_id = ? AND h.harness_session_id = ? AND h.workspace_id = ?"
                            + " AND h.head_kind = 'MANAGED_SESSION'"
                            + " AND h.journal_revision = ? AND h.committed_sequence = ?"
                            + " AND h.compacted_through_revision = 0"
                            + " AND (h.wake_seal_revision IS NULL OR h.wake_seal_revision <> h.journal_revision)"
                            + " AND h.is_wake_scan_pending = TRUE"
                            + " AND ? > " + ManagedSchemaTime.SQL_NOW
                            + " AND" + UNOWNED,
                    wakeAtMillis, candidate.tenantId(), candidate.sessionId(), candidate.workspaceId(),
                    candidate.journalRevision(), candidate.committedSequence(), wakeAtMillis) == 1;
        }));
    }

    private static String sessionKey(Candidate candidate) {
        return candidate.tenantId() + '\0' + candidate.sessionId();
    }

    private static boolean sameSession(Candidate left, Candidate right) {
        return left.tenantId().equals(right.tenantId()) && left.sessionId().equals(right.sessionId());
    }
}
