package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedOpsSnapshotStore;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

/** SQL-backed control-plane workload snapshot (H2 MySQL mode and MySQL 8+ compatible). */
@Repository
public class JdbcManagedOpsSnapshotStore implements ManagedOpsSnapshotStore {
    private static final String SESSION_COUNTS_SQL =
            "SELECT COUNT(*), "
                    + "COALESCE(SUM(CASE WHEN harness_placement_state = 'ACTIVE' THEN 1 ELSE 0 END), 0) "
                    + "FROM ma_session "
                    + "WHERE session_kind = 'PUBLIC' AND status = 'ACTIVE' "
                    + "AND deleted_at IS NULL AND retired_at IS NULL";

    private static final String TURN_COUNTS_SQL =
            "SELECT "
                    + "COALESCE(SUM(CASE WHEN t.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING') "
                    + "THEN 1 ELSE 0 END), 0), "
                    + "COALESCE(SUM(CASE WHEN t.status IN ('ACCEPTED', 'RUNNING') AND t.error_code = ? "
                    + "THEN 1 ELSE 0 END), 0), "
                    + "COALESCE(SUM(CASE WHEN t.status = 'RECOVERY_BLOCKED' "
                    + "OR (t.status IN ('ACCEPTED', 'RUNNING') AND t.error_code IN (?, ?, ?)) "
                    + "THEN 1 ELSE 0 END), 0) "
                    + "FROM ma_turn t "
                    + "INNER JOIN ma_session s "
                    + "ON s.tenant_id = t.tenant_id AND s.session_id = t.session_id "
                    + "WHERE t.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING', 'RECOVERY_BLOCKED') "
                    + "AND s.session_kind = 'PUBLIC' AND s.status = 'ACTIVE' "
                    + "AND s.deleted_at IS NULL AND s.retired_at IS NULL";

    private static final String PENDING_ACTIONS_SQL =
            "SELECT COUNT(*) "
                    + "FROM ma_session_record r "
                    + "INNER JOIN ma_session s "
                    + "ON s.tenant_id = r.tenant_id AND s.session_id = r.session_id "
                    + "WHERE r.record_kind = 'ACTION' AND r.state = 'requested' "
                    + "AND s.session_kind = 'PUBLIC' AND s.status = 'ACTIVE' "
                    + "AND s.deleted_at IS NULL AND s.retired_at IS NULL";

    private static final String RECOVERY_HEADS_SQL =
            "SELECT COUNT(*) "
                    + "FROM ma_session_head h "
                    + "INNER JOIN ma_session s "
                    + "ON s.tenant_id = h.tenant_id AND s.session_id = h.harness_session_id "
                    + "WHERE h.head_kind = 'MANAGED_SESSION' "
                    + "AND h.recovery_status IS NOT NULL AND h.recovery_status <> 'READY' "
                    + "AND s.session_kind = 'PUBLIC' AND s.status = 'ACTIVE' "
                    + "AND s.deleted_at IS NULL AND s.retired_at IS NULL";

    private final JdbcTemplate jdbc;

    public JdbcManagedOpsSnapshotStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public WorkloadSnapshot readWorkload() {
        long[] sessionCounts = jdbc.queryForObject(SESSION_COUNTS_SQL, (rs, rowNum) -> new long[] {
            rs.getLong(1),
            rs.getLong(2)
        });
        long[] turnCounts = jdbc.queryForObject(
                TURN_COUNTS_SQL,
                (rs, rowNum) -> new long[] {
                    rs.getLong(1),
                    rs.getLong(2),
                    rs.getLong(3)
                },
                TurnExecutionStore.HARNESS_ACTION_PARKED,
                TurnExecutionStore.WORKFLOW_RECOVERY_BLOCKED,
                TurnExecutionStore.RUNTIME_RECOVERY_BLOCKED,
                TurnExecutionStore.HARNESS_RECOVERY_BLOCKED);
        Long pendingActions = jdbc.queryForObject(PENDING_ACTIONS_SQL, Long.class);
        Long recoveryBlockedHeads = jdbc.queryForObject(RECOVERY_HEADS_SQL, Long.class);

        long activeSessions = sessionCounts != null ? sessionCounts[0] : 0L;
        long harnessPlacedSessions = sessionCounts != null ? sessionCounts[1] : 0L;
        long activeTurns = turnCounts != null ? turnCounts[0] : 0L;
        long actionParkedTurns = turnCounts != null ? turnCounts[1] : 0L;
        long recoveryBlockedTurns = turnCounts != null ? turnCounts[2] : 0L;

        return new WorkloadSnapshot(
                activeSessions,
                harnessPlacedSessions,
                activeTurns,
                actionParkedTurns,
                recoveryBlockedTurns,
                pendingActions != null ? pendingActions : 0L,
                recoveryBlockedHeads != null ? recoveryBlockedHeads : 0L);
    }
}
