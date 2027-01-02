package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.PendingPage;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.SuspectBoot;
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

    private static final int MAX_BOOT_BATCH = 64;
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

    private WakeRecoveryQueries() {}

    static PendingPage findPendingPage(JdbcTemplate jdbc, String defaultWorkspace, int limit,
            Set<String> excludedKeys, Set<String> saturatedTenants, WakeCursor after,
            List<SuspectBoot> suspectBoots) {
        if (limit <= 0) {
            return new PendingPage(List.of(), null);
        }
        Set<String> excluded = excludedKeys == null ? Set.of() : excludedKeys;
        Set<String> saturated = saturatedTenants == null ? Set.of() : saturatedTenants;
        List<SuspectBoot> boots = suspectBoots == null ? List.of() : suspectBoots;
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
            WakeCursor after, List<SuspectBoot> boots) {
        // SQL excludes only the first 64 keys; over-fetch by the rest so in-memory filtering still fills a page.
        int fetchLimit = limit + extraSqlExcludedKeys(excludedKeys);
        Map<String, TimedCandidate> merged = new LinkedHashMap<>();
        collectBranch(merged, queryBranch(jdbc, defaultWorkspace, fetchLimit, hinted,
                " AND h.state = 'SEALED' AND h.wake_retry_at <= " + ManagedSchemaTime.SQL_NOW,
                List.of(), excludedKeys, saturatedTenants, after));
        collectBranch(merged, queryBranch(jdbc, defaultWorkspace, fetchLimit, hinted,
                " AND h.state = 'ACTIVE' AND (h.writer_lease_until IS NULL OR h.writer_lease_until <= "
                        + ManagedSchemaTime.SQL_NOW + ") AND h.wake_retry_at <= " + ManagedSchemaTime.SQL_NOW,
                List.of(), excludedKeys, saturatedTenants, after));
        if (!boots.isEmpty()) {
            String bootLapsedPredicate = " AND h.writer_boot_epoch IS NOT NULL AND h.wake_retry_at <= "
                    + ManagedSchemaTime.SQL_NOW + " AND NOT " + HeadLiveness.bootLive("h");
            for (int start = 0; start < boots.size(); start += MAX_BOOT_BATCH) {
                List<SuspectBoot> batch = boots.subList(
                        start, Math.min(start + MAX_BOOT_BATCH, boots.size()));
                List<Object> branchArgs = new ArrayList<>(batch.size() * 3);
                StringBuilder condition = new StringBuilder(" AND h.state = 'ACTIVE' AND (");
                for (int i = 0; i < batch.size(); i++) {
                    if (i > 0) {
                        condition.append(" OR ");
                    }
                    SuspectBoot boot = batch.get(i);
                    // The captured leaseUntil makes a boot that expired since discovery match any head epoch.
                    condition.append("(h.writer_id = ? AND (h.writer_boot_epoch <> ? OR ? <= "
                            + ManagedSchemaTime.SQL_NOW + "))");
                    branchArgs.add(boot.bootId());
                    branchArgs.add(boot.leaseEpoch());
                    branchArgs.add(boot.leaseUntil());
                }
                condition.append(')').append(bootLapsedPredicate);
                collectBranch(merged, queryBranch(jdbc, defaultWorkspace, fetchLimit, hinted,
                        condition.toString(), branchArgs, excludedKeys, saturatedTenants, after));
            }
        }
        List<TimedCandidate> filtered = new ArrayList<>(merged.size());
        for (TimedCandidate row : merged.values()) {
            if (!excludedKeys.contains(sessionKey(row.candidate()))) {
                filtered.add(row);
            }
        }
        if (filtered.size() <= 1) {
            return filtered;
        }
        filtered.sort(TIMED_ORDER);
        return filtered.size() <= limit ? filtered : filtered.subList(0, limit);
    }

    private static int extraSqlExcludedKeys(Set<String> excludedKeys) {
        if (excludedKeys.size() <= MAX_SQL_EXCLUDED_KEYS) {
            return 0;
        }
        int validKeys = 0;
        for (String key : excludedKeys) {
            int separator = key.indexOf('\0');
            if (separator > 0 && separator < key.length() - 1) {
                validKeys++;
            }
        }
        return Math.max(0, validKeys - MAX_SQL_EXCLUDED_KEYS);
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

    static List<SuspectBoot> findSuspectBoots(JdbcTemplate jdbc) {
        List<SuspectBoot> suspects = new ArrayList<>();
        jdbc.query("SELECT boot_id, lease_epoch, lease_until FROM ma_harness_boot"
                        + " WHERE lease_until <= " + ManagedSchemaTime.SQL_NOW + " OR lease_epoch > 1",
                row -> {
                    suspects.add(new SuspectBoot(row.getString("boot_id"), row.getLong("lease_epoch"),
                            row.getLong("lease_until")));
                });
        return suspects;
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
