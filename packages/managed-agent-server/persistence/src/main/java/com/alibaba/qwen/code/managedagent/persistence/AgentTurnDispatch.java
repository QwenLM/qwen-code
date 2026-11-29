package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessObservationTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Optional;

final class AgentTurnDispatch {
    private static final String DUE_HARNESS_PARK = "t.status IN ('ACCEPTED', 'RUNNING') AND t.error_code = ?"
            + " AND t.harness_event_epoch IS NOT NULL"
            + " AND (t.dispatch_lease_until IS NULL OR t.dispatch_lease_until < ?)"
            + " AND (t.retry_after IS NULL OR t.retry_after <= ?)";
    private static final String OBSERVABLE_PLACEMENT = "(s.harness_placement_epoch = 0"
            + " OR (s.harness_owner_boot_id = s.harness_boot_id AND s.harness_placement_state IN ('ACTIVE', 'QUIESCING')))";

    private final AgentStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final Clock clock;

    AgentTurnDispatch(AgentStoreRows storeRows, JdbcTemplate jdbc, Clock clock) {
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.clock = clock;
    }

    List<DispatchTarget> findDispatchable(long now, int limit) {
        // Parked recovery has separate lanes. Cancellation still uses normal dispatch.
        return jdbc.query(
                "SELECT tenant_id, session_id, turn_id FROM ma_turn WHERE status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')"
                        + " AND (dispatch_lease_until IS NULL OR dispatch_lease_until < ? OR " + AgentTurnHandOff.HARNESS_HELD_CANCEL + ")"
                        + " AND (retry_after IS NULL OR retry_after <= ? OR " + AgentTurnHandOff.HARNESS_HELD_CANCEL + ")"
                        + " AND (status = 'CANCELLING' OR error_code IS NULL OR error_code NOT IN ('"
                        + AgentStateStore.WORKFLOW_RECOVERY_BLOCKED + "', '" + AgentStateStore.RUNTIME_RECOVERY_BLOCKED
                        + "', '" + AgentStateStore.HARNESS_RECOVERY_BLOCKED + "'))"
                        + " AND (status = 'CANCELLING' OR NOT EXISTS (SELECT 1 FROM ma_session_worktree w"
                        + " WHERE w.tenant_id = ma_turn.tenant_id AND w.session_id = ma_turn.session_id AND w.state <> 'READY'))"
                        + " ORDER BY gmt_modified ASC LIMIT ?",
                (result, row) -> new DispatchTarget(
                        result.getString("tenant_id"),
                        result.getString("session_id"),
                        result.getString("turn_id")), now, now, limit);
    }

    boolean hasDueHarnessRecoveryParked(long now) {
        return !jdbc.query("SELECT 1 FROM ma_turn t WHERE " + DUE_HARNESS_PARK + " LIMIT 1",
                (row, index) -> 1, AgentStateStore.HARNESS_RECOVERY_BLOCKED, now, now).isEmpty();
    }

    List<HarnessObservationTarget> findHarnessRecoveryParked(long now, List<String> bootIds, int limit) {
        if (bootIds.isEmpty()) {
            return List.of();
        }
        var args = new ArrayList<Object>(List.of(AgentStateStore.HARNESS_RECOVERY_BLOCKED, now, now));
        args.addAll(bootIds);
        args.add(limit);
        String boots = String.join(", ", Collections.nCopies(bootIds.size(), "?"));
        return jdbc.query("SELECT t.tenant_id, t.session_id, t.turn_id,"
                        + " s.harness_boot_id, t.harness_event_epoch, s.harness_placement_epoch FROM ma_turn t"
                        + " JOIN ma_session s ON s.tenant_id = t.tenant_id AND s.session_id = t.session_id"
                        + " WHERE " + DUE_HARNESS_PARK
                        + " AND s.harness_boot_id IN (" + boots + ") AND " + OBSERVABLE_PLACEMENT
                        + " AND NOT EXISTS (SELECT 1 FROM ma_session_worktree w WHERE w.tenant_id = t.tenant_id"
                        + " AND w.session_id = t.session_id AND w.state <> 'READY')"
                        + " ORDER BY t.retry_after ASC, t.gmt_modified ASC LIMIT ?",
                (row, index) -> new HarnessObservationTarget(row.getString("tenant_id"),
                        row.getString("session_id"), row.getString("turn_id"), row.getString("harness_boot_id"),
                        row.getString("harness_event_epoch"), row.getLong("harness_placement_epoch")), args.toArray());
    }

    List<DispatchTarget> findRuntimeRecoveryParked(long now, int limit) {
        // D7-2: a Turn whose parked Runtime execution still cannot be proved
        // either way waits for its recheck, never for a dispatch. A cancel
        // is not scanned here: the normal sweep owns that lane.
        return jdbc.query(
                "SELECT tenant_id, session_id, turn_id FROM ma_turn WHERE status IN ('ACCEPTED', 'RUNNING') AND error_code = '"
                        + AgentStateStore.RUNTIME_RECOVERY_BLOCKED
                        + "' AND (dispatch_lease_until IS NULL OR dispatch_lease_until < ?) AND (retry_after IS NULL OR retry_after <= ?) ORDER BY retry_after ASC, gmt_modified ASC LIMIT ?",
                (result, row) -> new DispatchTarget(
                        result.getString("tenant_id"),
                        result.getString("session_id"),
                        result.getString("turn_id")), now, now, limit);
    }

    Optional<TurnRecord> claimTurn(String tenantId, String sessionId, String turnId, String owner,
            Duration leaseDuration, HarnessObservationTarget observation) {
        String observationFence = " AND (status = 'CANCELLING' OR error_code IS NULL OR error_code <> ?)";
        if (observation != null) {
            // Lock Session before Turn so boot and placement are checked with the lease.
            if (jdbc.query("SELECT 1 FROM ma_session s WHERE s.tenant_id = ? AND s.session_id = ?"
                            + " AND s.session_kind = 'PUBLIC' AND s.harness_boot_id = ?"
                            + " AND s.harness_placement_epoch = ? AND " + OBSERVABLE_PLACEMENT + " FOR UPDATE",
                    (row, index) -> 1, tenantId, sessionId,
                    observation.bootId(), observation.placementEpoch()).isEmpty()) {
                return Optional.empty();
            }
            observationFence = " AND status <> 'CANCELLING' AND error_code = ? AND harness_event_epoch = ?";
        }
        long now = clock.millis();
        var args = new ArrayList<Object>(List.of(owner, now + leaseDuration.toMillis(),
                AgentStateStore.HARNESS_ACTION_PARKED, now, tenantId, sessionId, turnId, now, now,
                AgentStateStore.HARNESS_RECOVERY_BLOCKED));
        if (observation != null) {
            args.add(observation.eventEpoch());
        }
        int updated = jdbc.update("UPDATE ma_turn SET"
                        + " dispatch_owner = ?, dispatch_lease_until = ?,"
                        + " error_code = CASE WHEN error_code = ? THEN NULL ELSE error_code END,"
                        + " gmt_modified = ?, version = version + 1 WHERE"
                        + " tenant_id = ? AND session_id = ? AND turn_id = ?"
                        + " AND status IN ('ACCEPTED', 'RUNNING',"
                        + " 'CANCELLING') AND (dispatch_lease_until IS NULL"
                        + " OR dispatch_lease_until < ? OR " + AgentTurnHandOff.HARNESS_HELD_CANCEL + ") AND (retry_after IS"
                        + " NULL OR retry_after <= ? OR " + AgentTurnHandOff.HARNESS_HELD_CANCEL + ") AND (status = 'CANCELLING' OR NOT EXISTS"
                        + " (SELECT 1 FROM ma_session_worktree w WHERE w.tenant_id = ma_turn.tenant_id"
                        + " AND w.session_id = ma_turn.session_id AND w.state <> 'READY'))"
                        + observationFence, args.toArray());
        return updated == 0 ? Optional.empty()
                : storeRows.findTurn(tenantId, sessionId, turnId);
    }
}
