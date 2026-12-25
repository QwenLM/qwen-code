package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;

/** Hands an admitted Turn's dispatch lease to the Hosted Harness that pushes its events. */
final class AgentTurnHandOff {
    private static final String HARNESS_HELD = "dispatch_owner LIKE '"
            + AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX + "%'";
    // A pull holder is reached only through its poll, so the dispatcher cannot stream its Turns.
    private static final String PULL_HELD = "EXISTS (SELECT 1 FROM ma_session s WHERE s.tenant_id = ma_turn.tenant_id"
            + " AND s.session_id = ma_turn.session_id AND s.is_harness_pull_held = 1"
            + " AND s.harness_placement_state <> 'RELEASED')";
    // The Harness renews the lease of a Turn it holds while it pushes, so
    // the cancel lane takes such a Turn back without waiting for a lapse.
    // A pull holder keeps its Turn instead and receives the cancel through its poll.
    static final String HARNESS_HELD_CANCEL = "(status = 'CANCELLING' AND " + HARNESS_HELD
            + " AND NOT " + PULL_HELD + ")";
    // A block belongs to the Harness that reported it, so a successor's recovery admission drops it, and so does the
    // Turn's next event. MySQL assigns from left to right: the message is decided before the code changes.
    static final String CLEAR_HARNESS_BLOCK = " error_message = CASE WHEN error_code = '"
            + AgentStateStore.HARNESS_RECOVERY_BLOCKED + "' THEN NULL ELSE error_message END,"
            + " error_code = CASE WHEN error_code = '" + AgentStateStore.HARNESS_RECOVERY_BLOCKED
            + "' THEN NULL ELSE error_code END,";
    private final AgentTurnExecution turnExecution;
    private final AgentEventJournal eventJournal;
    private final AgentStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final Clock clock;

    AgentTurnHandOff(AgentTurnExecution turnExecution, AgentEventJournal eventJournal, AgentStoreRows storeRows,
            JdbcTemplate jdbc, Clock clock) {
        this.turnExecution = turnExecution;
        this.eventJournal = eventJournal;
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.clock = clock;
    }

    /** For an admission that moves no cursor: the Harness that reported the block took its own Turn back. */
    static void clearHarnessBlock(JdbcTemplate jdbc, TurnRecord turn, long now) {
        // The waits of the blocked Turn were not charged. Without the block they would count against its budget.
        jdbc.update("UPDATE ma_turn SET" + CLEAR_HARNESS_BLOCK + " consecutive_failures = 0,"
                        + " budget_exempt_failures = 0, gmt_modified = ?, version = version + 1 WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND error_code = ?",
                now, turn.tenantId(), turn.sessionId(), turn.turnId(), AgentStateStore.HARNESS_RECOVERY_BLOCKED);
    }

    void handOverTurn(String tenantId, String sessionId, String turnId, String owner, String harnessBootId) {
        TurnRecord turn = storeRows.requireSessionTurnForUpdate(tenantId, sessionId, turnId, true).turn();
        if (!storeRows.holdsTurnLease(turn, owner)) {
            return;
        }
        // The key that retractContinuationOutput checks before it blanks this Harness's output.
        String reconciliationKey = "reconcile:" + harnessBootId + ":" + turn.harnessEventEpoch() + ":" + turnId;
        if (!eventJournal.hasSourceEvent(tenantId, sessionId, reconciliationKey)) {
            eventJournal.appendEvent(tenantId, sessionId, turnId, "stream.reconciled",
                    Map.of(), false, reconciliationKey, clock.millis());
        }
        turnExecution.releaseTurnLease(tenantId, sessionId, turnId, owner);
    }

    boolean recordAdmissionHandOff(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch, long lastEventId,
            String harnessOwner, Duration leaseDuration) {
        turnExecution.recordAdmission(tenantId, sessionId, turnId, owner, eventEpoch, lastEventId);
        // A cancelling Turn stays with the dispatcher, which delivers the cancel.
        return jdbc.update("UPDATE ma_turn SET dispatch_owner = ?, dispatch_lease_until = "
                        + ManagedSchemaTime.SQL_NOW + " + ?,"
                        + " gmt_modified = ?, version = version + 1 WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND dispatch_owner = ?"
                        + " AND status = 'RUNNING'",
                harnessOwner, leaseDuration.toMillis(), clock.millis(), tenantId, sessionId,
                turnId, owner) == 1;
    }

    boolean adoptIngestAdmission(String tenantId, String sessionId, String turnId, String promptId,
            String writerId, String eventEpoch, long lastEventId, Duration leaseDuration) {
        // Session-row lock first; see recordAdmission.
        if (!writerId.equals(storeRows.requireSessionForUpdate(tenantId, sessionId).harnessBootId())) {
            return false;
        }
        String harnessOwner = AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX + writerId;
        // The live-lease test is claimTurn's, so adoption and a claim cannot both take the Turn.
        if (jdbc.update("UPDATE ma_turn SET dispatch_owner = ?, dispatch_lease_until = "
                        + ManagedSchemaTime.SQL_NOW + " + ?, gmt_modified = ?, version = version + 1"
                        + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ? AND prompt_id = ?"
                        + " AND status = 'ACCEPTED' AND is_submission_attempted = TRUE"
                        + " AND harness_event_epoch IS NULL AND (error_code IS NULL OR error_code NOT IN (?, ?, ?))"
                        + " AND (dispatch_lease_until IS NULL OR dispatch_lease_until < "
                        + ManagedSchemaTime.SQL_NOW + ")",
                harnessOwner, leaseDuration.toMillis(), clock.millis(), tenantId, sessionId, turnId, promptId,
                AgentStateStore.WORKFLOW_RECOVERY_BLOCKED, AgentStateStore.RUNTIME_RECOVERY_BLOCKED,
                AgentStateStore.HARNESS_RECOVERY_BLOCKED) != 1) {
            return false;
        }
        turnExecution.recordAdmission(tenantId, sessionId, turnId, harnessOwner, eventEpoch, lastEventId);
        return true;
    }

    boolean recordStreamHandOff(String tenantId, String sessionId, String turnId, String owner,
            String eventEpoch, String harnessOwner, Duration leaseDuration) {
        return jdbc.update("UPDATE ma_turn SET dispatch_owner = ?, dispatch_lease_until = "
                        + ManagedSchemaTime.SQL_NOW + " + ?,"
                        + " gmt_modified = ?, version = version + 1 WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND dispatch_owner = ?"
                        + " AND dispatch_lease_until >= " + ManagedSchemaTime.SQL_NOW + " AND harness_event_epoch = ?"
                        + " AND status IN ('RUNNING', 'CANCELLING')",
                harnessOwner, leaseDuration.toMillis(), clock.millis(), tenantId, sessionId,
                turnId, owner, eventEpoch) == 1;
    }

    List<DispatchTarget> findPullHeldCancels(int limit) {
        return jdbc.query("SELECT tenant_id, session_id, turn_id FROM ma_turn WHERE status = 'CANCELLING'"
                        + " AND " + HARNESS_HELD + " AND dispatch_lease_until >= " + ManagedSchemaTime.SQL_NOW
                        + " AND (retry_after IS NULL OR retry_after <= " + ManagedSchemaTime.SQL_NOW + ") AND " + PULL_HELD
                        + " ORDER BY gmt_modified ASC LIMIT ?",
                (row, index) -> new DispatchTarget(row.getString(1), row.getString(2), row.getString(3)),
                limit);
    }

    /** One delivery per pace across every Java instance; the Harness's lease renewals leave retry_after alone. */
    boolean paceHeldCancel(String tenantId, String sessionId, String turnId, Duration pace) {
        return jdbc.update("UPDATE ma_turn SET retry_after = " + ManagedSchemaTime.SQL_NOW
                        + " + ?, version = version + 1 WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND status = 'CANCELLING' AND " + HARNESS_HELD
                        + " AND (retry_after IS NULL OR retry_after <= " + ManagedSchemaTime.SQL_NOW + ")",
                pace.toMillis(), tenantId, sessionId, turnId) == 1;
    }
}
