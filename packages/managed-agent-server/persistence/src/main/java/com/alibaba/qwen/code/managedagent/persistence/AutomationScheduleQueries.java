package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.ScheduleCursor;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.SchedulePage;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.ScheduleRow;
import com.alibaba.qwen.code.managedagent.repository.AutomationShards;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Set;

final class AutomationScheduleQueries {
    private AutomationScheduleQueries() {
    }

    static SchedulePage listReadable(JdbcTemplate jdbc, RowMapper<ScheduleRow> mapper,
            String tenantId, String actorId, ScheduleCursor cursor, int limit) {
        if (actorId == null || actorId.isEmpty()) {
            return new SchedulePage(List.of(), false);
        }
        try {
            ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        } catch (IllegalArgumentException error) {
            return new SchedulePage(List.of(), false);
        }
        boolean h2 = Boolean.TRUE.equals(jdbc.execute((ConnectionCallback<Boolean>) connection ->
                "H2".equals(connection.getMetaData().getDatabaseProductName())));
        List<Object> arguments = new ArrayList<>(List.of(tenantId, actorId, tenantId, tenantId, actorId));
        String privateClause = ExternalPrivateWorkspaceGuard.notHiddenClause(
                jdbc, tenantId, actorId, arguments, "s.workspace_id");
        String select =
                "WITH RECURSIVE readable_workspace (tenant_identity, workspace_identity) AS ("
                        + " SELECT CONCAT(w.tenant_id, '!'), CONCAT(w.workspace_id, '!')"
                        + " FROM ma_workspace w JOIN ma_workspace_access a"
                        + " ON a.tenant_id = w.tenant_id AND "
                        + workspaceMatch("a.workspace_id", "w.workspace_id", h2)
                        + " WHERE w.tenant_id = ? AND w.workspace_kind = 'ROOT'"
                        + " AND a.actor_id = ? AND a.role IN ('READER', 'OPERATOR', 'OWNER')"
                        + " UNION SELECT CONCAT(c.tenant_id, '!'), CONCAT(c.workspace_id, '!')"
                        + " FROM ma_workspace c JOIN readable_workspace p"
                        + " ON c.tenant_id = " + unsuffixedText("p.tenant_identity")
                        + " AND " + workspaceMatch(ManagedSchemaJdbcTemplate.binaryIdentity("c.parent_workspace_id", h2),
                                unsuffixedIdentity("p.workspace_identity", h2), h2)
                        + " WHERE c.tenant_id = ? AND c.workspace_kind = 'CHILD_GIT')"
                        + " SELECT " + ManagedSchemaProjection.SCHEDULE.columns("s")
                        + " FROM ma_schedule s WHERE s.tenant_id = ?"
                        + " AND EXISTS (SELECT 1 FROM readable_workspace r WHERE s.tenant_id = "
                        + unsuffixedText("r.tenant_identity")
                        + " AND " + workspaceMatch(ManagedSchemaJdbcTemplate.binaryIdentity("s.workspace_id", h2),
                                unsuffixedIdentity("r.workspace_identity", h2), h2) + ")"
                        + " AND EXISTS (SELECT 1 FROM ma_session ms WHERE ms.tenant_id = s.tenant_id"
                        + " AND ms.session_id = s.session_id AND (ms.owner_only = 0"
                        + " OR COALESCE(ms.owner_actor_key, ms.creator_actor_key) = ?))"
                        + privateClause;
        List<ScheduleRow> rows;
        if (cursor == null) {
            arguments.add(limit + 1);
            rows = jdbc.query(select + " ORDER BY s.gmt_create DESC,"
                    + " s.schedule_id DESC LIMIT ?", mapper, arguments.toArray());
        } else {
            arguments.add(cursor.createdAt());
            arguments.add(cursor.createdAt());
            arguments.add(cursor.scheduleId());
            arguments.add(limit + 1);
            rows = jdbc.query(select + " AND (s.gmt_create < ?"
                    + " OR (s.gmt_create = ? AND s.schedule_id < ?))"
                    + " ORDER BY s.gmt_create DESC, s.schedule_id DESC"
                    + " LIMIT ?", mapper, arguments.toArray());
        }
        boolean hasMore = rows.size() > limit;
        return new SchedulePage(hasMore ? rows.subList(0, limit) : rows,
                hasMore);
    }

    // MySQL's utf8mb4_bin (the table default of ma_workspace_access and ma_schedule) is PAD SPACE,
    // so the plain equality alone folds a trailing-space identity onto its unpadded twin. Keep both
    // conjuncts: the plain equality first so the indexed seek survives (a binary value probing a
    // VARCHAR index drops that column from the lookup), the cast second so the match is byte-exact.
    private static String workspaceMatch(String column, String identity, boolean h2) {
        String indexedEquality = column + " = " + identity;
        return h2 ? indexedEquality : indexedEquality
                + " AND CAST(" + column + " AS BINARY) = CAST(" + identity + " AS BINARY)";
    }

    private static String unsuffixedIdentity(String identity, boolean h2) {
        // Strip only the CTE's PAD SPACE sentinel for indexed joins; H2 needs UTF-8 bytes first.
        if (!h2) {
            return unsuffixedText(identity);
        }
        String binary = ManagedSchemaJdbcTemplate.binaryIdentity(identity, true);
        return "SUBSTRING(" + binary + ", 1, OCTET_LENGTH(" + binary + ") - 1)";
    }

    private static String unsuffixedText(String identity) {
        return "SUBSTRING(" + identity + ", 1, CHAR_LENGTH(" + identity + ") - 1)";
    }

    /**
     * Session-scoped page for the internal writer-binding routes: the binding
     * already authorized this exact Session, so the filter is the Session
     * itself, applied before the page limit (a controller-side post-filter
     * would cut the page first and derive a wrong cursor). No actor/workspace
     * reachability is re-derived here.
     */
    static SchedulePage listSession(JdbcTemplate jdbc, RowMapper<ScheduleRow> mapper,
            String tenantId, String sessionId, ScheduleCursor cursor, int limit) {
        // Retired definitions are history, not capacity: the internal list
        // feeds the model's inline tool_result, so the page is bounded by the
        // live capacity (32), never by the Session's lifetime creations.
        String select = "SELECT " + ManagedSchemaProjection.SCHEDULE.columns("s")
                + " FROM ma_schedule s WHERE s.tenant_id = ? AND s.session_id = ?"
                + " AND s.state = ?";
        List<ScheduleRow> rows = cursor == null
                ? jdbc.query(select + " ORDER BY s.gmt_create DESC,"
                        + " s.schedule_id DESC LIMIT ?", mapper, tenantId,
                        sessionId, AutomationLedgerStore.STATE_LIVE, limit + 1)
                : jdbc.query(select + " AND (s.gmt_create < ?"
                        + " OR (s.gmt_create = ? AND s.schedule_id < ?))"
                        + " ORDER BY s.gmt_create DESC, s.schedule_id DESC"
                        + " LIMIT ?", mapper, tenantId, sessionId,
                        AutomationLedgerStore.STATE_LIVE, cursor.createdAt(),
                        cursor.createdAt(), cursor.scheduleId(), limit + 1);
        boolean hasMore = rows.size() > limit;
        return new SchedulePage(hasMore ? rows.subList(0, limit) : rows,
                hasMore);
    }

    static int countLive(JdbcTemplate jdbc, String tenantId, String sessionId,
            String liveState) {
        Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM"
                        + " ma_schedule WHERE tenant_id = ?"
                        + " AND session_id = ? AND state = ?", Integer.class,
                tenantId, sessionId, liveState);
        return count == null ? 0 : count;
    }

    static AutomationShards schedulerShards(JdbcTemplate jdbc, String owner) {
        List<String> owners = new ArrayList<>(jdbc.queryForList("SELECT node_id FROM ma_automation_scheduler"
                + " WHERE lease_until >= " + ManagedSchemaTime.SQL_NOW + " AND node_id <> ?", String.class, owner));
        // Include a joining scanner locally before advertising it to other scanners.
        owners.add(owner);
        return AutomationShards.ownedBy(owners, owner);
    }

    static void renewScheduler(JdbcTemplate jdbc, String owner, long leaseMillis) {
        String now = ManagedSchemaTime.SQL_NOW;
        jdbc.update("INSERT INTO ma_automation_scheduler (node_id, lease_until, gmt_create, gmt_modified)"
                        + " VALUES (?, LEAST(" + now + " + ?, " + Long.MAX_VALUE + "), " + now + ", " + now + ")"
                        + " ON DUPLICATE KEY UPDATE lease_until = VALUES(lease_until), gmt_modified = VALUES(gmt_modified)",
                owner, leaseMillis);
        jdbc.update("DELETE FROM ma_automation_scheduler WHERE lease_until < " + now + " LIMIT 100");
    }

    private static String shardFilter(AutomationShards shards, String prefix, List<Object> args) {
        if (shards.equals(AutomationShards.ALL)) {
            return "";
        }
        if (shards.isEmpty()) {
            return " AND 1 = 0";
        }
        args.addAll(shards.ids());
        return " AND " + prefix + "shard_id IN (" + String.join(",", Collections.nCopies(shards.ids().size(), "?")) + ")";
    }

    static AutomationLedgerStore.DeliveryBacklog deliveryBacklog(JdbcTemplate jdbc, long now, long capacity,
            AutomationShards shards) {
        List<Object> args = new ArrayList<>(List.of(now, AutomationLedgerStore.OUTCOME_FIRING));
        return jdbc.query("SELECT tenant_id, COUNT(*), MIN(gmt_create),"
                        + " SUM(CASE WHEN next_retry_at <= ? THEN 1 ELSE 0 END)"
                        + " FROM ma_schedule_occurrence WHERE outcome = ?"
                        + shardFilter(shards, "", args) + " GROUP BY tenant_id",
                rs -> {
                    var counts = new java.util.HashMap<String, Long>();
                    long pending = 0;
                    long oldest = Long.MAX_VALUE;
                    long pressure = 0;
                    while (rs.next()) {
                        counts.put(rs.getString(1), rs.getLong(2));
                        pending += rs.getLong(2);
                        oldest = Math.min(oldest, rs.getLong(3));
                        // A single tenant cannot consume both delivery windows.
                        pressure += Math.min(capacity, rs.getLong(4));
                    }
                    return new AutomationLedgerStore.DeliveryBacklog(pending,
                            pending == 0 ? 0 : oldest, pressure, counts);
                }, args.toArray());
    }

    /** A disabled or retired definition's lost answer still needs recovery. */
    static List<ScheduleRow> findFiringSchedules(JdbcTemplate jdbc, long now, int limit, AutomationShards shards) {
        List<Object> args = new ArrayList<>(List.of(AutomationLedgerStore.OUTCOME_FIRING, now));
        // MySQL may drive the semi-join from either side. Narrow the firing
        // index before probing schedules, not just the final result set.
        String occurrences = shardFilter(shards, "o.", args);
        String schedules = shardFilter(shards, "s.", args);
        args.add(limit);
        return jdbc.query("SELECT " + ManagedSchemaProjection.SCHEDULE.columns("s") + " FROM ma_schedule s"
                        + " WHERE (s.lease_until IS NULL OR s.lease_until < " + ManagedSchemaTime.SQL_NOW + ")"
                        + " AND EXISTS (SELECT 1 FROM ma_schedule_occurrence o"
                        + " WHERE o.tenant_id = s.tenant_id AND o.schedule_id = s.schedule_id"
                        + " AND o.outcome = ? AND o.next_retry_at <= ?" + occurrences + ")" + schedules
                        + " ORDER BY s.gmt_modified, s.schedule_id LIMIT ?",
                AutomationLedgerRows.SCHEDULE, args.toArray());
    }

    static long claim(JdbcTemplate jdbc, String tenantId, String scheduleId, String owner,
            long leaseMillis, long now) {
        int claimed = jdbc.update("UPDATE ma_schedule"
                        + " SET lease_owner = ?, lease_until = LEAST(" + ManagedSchemaTime.SQL_NOW
                        + " + ?, " + Long.MAX_VALUE + "),"
                        + " fence = fence + 1, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND (lease_until IS NULL OR lease_until < " + ManagedSchemaTime.SQL_NOW + ")",
                owner, leaseMillis, now, tenantId, scheduleId);
        if (claimed != 1) {
            return -1;
        }
        return jdbc.query("SELECT fence FROM ma_schedule"
                        + " WHERE tenant_id = ? AND schedule_id = ? AND lease_owner = ?",
                (result, row) -> result.getLong("fence"), tenantId, scheduleId,
                owner).stream().findFirst().orElse(-1L);
    }

    static List<ScheduleRow> findArmed(JdbcTemplate jdbc, RowMapper<ScheduleRow> mapper,
            String liveState, int limit) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.SCHEDULE.columns() + " FROM ma_schedule"
                        + " WHERE state = ? AND is_enabled = TRUE"
                        + " AND blocked_reason IS NULL"
                        + " AND (lease_until IS NULL OR lease_until < " + ManagedSchemaTime.SQL_NOW + ")"
                        + " ORDER BY gmt_modified, schedule_id LIMIT ?", mapper,
                liveState, limit);
    }

    static List<ScheduleRow> findArmed(JdbcTemplate jdbc, RowMapper<ScheduleRow> mapper,
            String liveState, long now, int limit, Set<String> excludedKeys,
            Set<String> saturatedTenants, boolean initializeFirst, AutomationLedgerStore.DueCursor after,
            AutomationShards shards) {
        StringBuilder sql = new StringBuilder("SELECT ")
                .append(ManagedSchemaProjection.SCHEDULE.columns())
                .append(" FROM ma_schedule WHERE state = ? AND is_enabled = TRUE"
                        + " AND blocked_reason IS NULL AND (lease_until IS NULL OR lease_until < "
                        + ManagedSchemaTime.SQL_NOW + ")");
        List<Object> args = new ArrayList<>(List.of(liveState));
        sql.append(shardFilter(shards, "", args));
        if (!saturatedTenants.isEmpty()) {
            sql.append(" AND tenant_id NOT IN (")
                    .append(String.join(",", Collections.nCopies(saturatedTenants.size(), "?")))
                    .append(")");
            args.addAll(saturatedTenants);
        }
        for (String key : excludedKeys) {
            int separator = key.indexOf('\0');
            if (separator > 0 && separator < key.length() - 1) {
                sql.append(" AND NOT (tenant_id = ? AND schedule_id = ?)");
                args.add(key.substring(0, separator));
                args.add(key.substring(separator + 1));
            }
        }
        var dueArgs = new ArrayList<>(args);
        dueArgs.add(now);
        String seek = "";
        if (after != null) {
            // MySQL 8.4 filters a row-value comparison after scanning the preceding keys.
            seek = " AND (next_fire_at > ? OR (next_fire_at = ? AND (schedule_id > ?"
                    + " OR (schedule_id = ? AND tenant_id > ?))))";
            dueArgs.addAll(List.of(after.at(), after.at(), after.scheduleId(),
                    after.scheduleId(), after.tenantId()));
        }
        dueArgs.add(limit);
        var due = jdbc.query(sql + " AND next_fire_at <= ?" + seek
                + " ORDER BY next_fire_at, schedule_id, tenant_id LIMIT ?", mapper, dueArgs.toArray());
        if (after != null && due.isEmpty()) {
            return findArmed(jdbc, mapper, liveState, now, limit, excludedKeys,
                    saturatedTenants, initializeFirst, null, shards);
        }
        int reserve = limit == 1 && !initializeFirst ? 0 : Math.max(1, limit / 10);
        int slots = Math.max(reserve, limit - due.size());
        if (slots == 0) {
            return due;
        }
        var coldArgs = new ArrayList<>(args);
        coldArgs.add(slots);
        var cold = jdbc.query(sql + " AND next_fire_at IS NULL"
                + " ORDER BY gmt_modified, schedule_id, tenant_id LIMIT ?", mapper, coldArgs.toArray());
        List<ScheduleRow> result = new ArrayList<>();
        var ready = due.iterator();
        var init = cold.iterator();
        while (result.size() < limit && (ready.hasNext() || init.hasNext())) {
            boolean takeInit = !ready.hasNext() || (init.hasNext()
                    && result.size() % 10 == (initializeFirst ? 0 : Math.min(9, limit - 1)));
            result.add(takeInit ? init.next() : ready.next());
        }
        return result;
    }
}
