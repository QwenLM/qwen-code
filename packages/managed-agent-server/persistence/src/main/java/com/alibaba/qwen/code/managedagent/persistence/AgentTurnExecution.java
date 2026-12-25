package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.LeasedTurn;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.persistence.ProjectedMessageParts.PreparedBatch;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;

final class AgentTurnExecution {
    private final AgentEventJournal eventJournal;
    private final AgentMessageProjection messageProjection;
    private final AgentSessionCommands sessionCommands;
    private final AgentStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final ObjectMapper objectMapper;
    private final Clock clock;
    private final JdbcJournalPacks packs;
    private final Duration leaseDuration;
    private final TransactionTemplate turnTx;

    AgentTurnExecution(AgentEventJournal eventJournal, AgentMessageProjection messageProjection,
            AgentSessionCommands sessionCommands, AgentStoreRows storeRows, JdbcTemplate jdbc,
            ObjectMapper objectMapper, Clock clock, JdbcJournalPacks packs, Duration leaseDuration,
            TransactionTemplate turnTx) {
        this.eventJournal = eventJournal;
        this.messageProjection = messageProjection;
        this.sessionCommands = sessionCommands;
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.objectMapper = objectMapper;
        this.clock = clock;
        this.packs = packs;
        this.leaseDuration = leaseDuration;
        this.turnTx = turnTx;
    }

    long databaseNow() {
        return storeRows.lifecycleDatabaseTime();
    }

    Optional<LeasedTurn> findLeasedTurn(String tenantId, String sessionId, String turnId) {
        return storeRows.findLeasedTurn(tenantId, sessionId, turnId);
    }

    List<DispatchTarget> findDispatchable(int limit) {
        // Workflow/Runtime parks have separate settlement paths. A due
        // Harness park is only observed while the Harness that reported it
        // holds the Session; cancellation uses the normal dispatch lane.
        return jdbc.query(
                "SELECT tenant_id, session_id, turn_id FROM ma_turn WHERE status IN ('ACCEPTED', 'RUNNING', 'CANCELLING') AND (dispatch_lease_until IS NULL OR dispatch_lease_until < " + ManagedSchemaTime.SQL_NOW + " OR " + AgentTurnHandOff.HARNESS_HELD_CANCEL + ") AND (retry_after IS NULL OR retry_after <= " + ManagedSchemaTime.SQL_NOW + " OR " + AgentTurnHandOff.HARNESS_HELD_CANCEL + ") AND (status = 'CANCELLING' OR error_code IS NULL OR error_code NOT IN ('" + AgentStateStore.WORKFLOW_RECOVERY_BLOCKED + "', '" + AgentStateStore.RUNTIME_RECOVERY_BLOCKED + "')) AND (status = 'CANCELLING' OR NOT EXISTS (SELECT 1 FROM ma_session_worktree w WHERE w.tenant_id = ma_turn.tenant_id AND w.session_id = ma_turn.session_id AND w.state <> 'READY')) ORDER BY gmt_modified ASC LIMIT ?",
                (result, row) -> new DispatchTarget(
                        result.getString("tenant_id"),
                        result.getString("session_id"),
                        result.getString("turn_id")), limit);
    }

    List<DispatchTarget> findRuntimeRecoveryParked(int limit) {
        // D7-2: a Turn whose parked Runtime execution still cannot be proved
        // either way waits for its recheck, never for a dispatch. A cancel
        // is not scanned here: the normal sweep owns that lane.
        return jdbc.query(
                "SELECT tenant_id, session_id, turn_id FROM ma_turn WHERE status IN ('ACCEPTED', 'RUNNING') AND error_code = '"
                        + AgentStateStore.RUNTIME_RECOVERY_BLOCKED
                        + "' AND (dispatch_lease_until IS NULL OR dispatch_lease_until < " + ManagedSchemaTime.SQL_NOW
                        + ") AND (retry_after IS NULL OR retry_after <= " + ManagedSchemaTime.SQL_NOW
                        + ") ORDER BY retry_after ASC, gmt_modified ASC LIMIT ?",
                (result, row) -> new DispatchTarget(
                        result.getString("tenant_id"),
                        result.getString("session_id"),
                        result.getString("turn_id")), limit);
    }

    Optional<TurnRecord> claimTurn(String tenantId, String sessionId, String turnId, String owner, Duration leaseDuration) {
        return JournalFencing.normalizeDeadlock("Turn claim transaction was selected as a deadlock victim.", () -> {
            int updated = jdbc.update("UPDATE ma_turn SET"
                            + " dispatch_owner = ?, dispatch_lease_until = " + ManagedSchemaTime.SQL_NOW + " + ?,"
                            + " error_code = CASE WHEN error_code = ? THEN NULL ELSE error_code END,"
                            + " gmt_modified = ?, version = version + 1 WHERE"
                            + " tenant_id = ? AND session_id = ? AND turn_id = ?"
                            + " AND status IN ('ACCEPTED', 'RUNNING',"
                            + " 'CANCELLING') AND (dispatch_lease_until IS NULL"
                            + " OR dispatch_lease_until < " + ManagedSchemaTime.SQL_NOW + " OR " + AgentTurnHandOff.HARNESS_HELD_CANCEL + ") AND (retry_after IS"
                            + " NULL OR retry_after <= " + ManagedSchemaTime.SQL_NOW + " OR " + AgentTurnHandOff.HARNESS_HELD_CANCEL + ") AND (status = 'CANCELLING' OR NOT EXISTS"
                            + " (SELECT 1 FROM ma_session_worktree w WHERE w.tenant_id = ma_turn.tenant_id"
                            + " AND w.session_id = ma_turn.session_id AND w.state <> 'READY'))",
                    owner, leaseDuration.toMillis(), AgentStateStore.HARNESS_ACTION_PARKED,
                    clock.millis(), tenantId, sessionId, turnId);
            return updated == 0 ? Optional.empty()
                    : storeRows.findTurn(tenantId, sessionId, turnId);
        });
    }

    boolean renewTurn(String tenantId, String sessionId, String turnId, String owner, Duration leaseDuration) {
        return jdbc.update("UPDATE ma_turn SET gmt_modified = " + ManagedSchemaTime.SQL_NOW
                        + ", dispatch_lease_until = " + ManagedSchemaTime.SQL_NOW + " + ?, version = version + 1"
                        + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ? AND dispatch_owner = ?"
                        + " AND status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')"
                        + " AND dispatch_lease_until >= " + ManagedSchemaTime.SQL_NOW,
                leaseDuration.toMillis(), tenantId, sessionId, turnId, owner) == 1;
    }

    void releaseTurnLease(String tenantId, String sessionId, String turnId, String owner) {
        jdbc.update("UPDATE ma_turn SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", dispatch_owner = NULL,"
                        + " dispatch_lease_until = NULL, version = version +"
                        + " 1 WHERE tenant_id = ? AND session_id = ? AND"
                        + " turn_id = ? AND dispatch_owner = ? AND status IN"
                        + " ('ACCEPTED', 'RUNNING', 'CANCELLING')",
                tenantId, sessionId, turnId, owner);
    }

    boolean markTurnRecoveryBlocked(String tenantId, String sessionId,
            String turnId, String owner, String errorCode, String errorMessage) {
        String retryAfter = AgentStateStore.HARNESS_RECOVERY_BLOCKED.equals(errorCode)
                ? ManagedSchemaTime.SQL_NOW + " + 15000" : "NULL";
        // A sampled Harness block can lift. Retain the unsettled outcome
        // and back off its read-only recheck without consuming retry budget.
        return jdbc.update("UPDATE ma_turn SET error_code = ?,"
                        + " error_message = ?, retry_after = " + retryAfter + ", dispatch_owner = NULL,"
                        + " dispatch_lease_until = NULL, gmt_modified = ?,"
                        + " version = version + 1 WHERE tenant_id = ? AND"
                        + " session_id = ? AND turn_id = ? AND"
                        + " dispatch_owner = ? AND dispatch_lease_until >= " + ManagedSchemaTime.SQL_NOW
                        + " AND status IN ('ACCEPTED', 'RUNNING',"
                        + " 'CANCELLING') AND (? <> ? OR status <> 'CANCELLING')",
                errorCode, errorMessage, clock.millis(), tenantId, sessionId, turnId,
                owner, errorCode, AgentStateStore.HARNESS_RECOVERY_BLOCKED) == 1;
    }

    boolean markTurnFailureRecovery(String tenantId, String sessionId, String turnId, String owner, String message) {
        var locked = storeRows.requireSessionTurnForUpdate(tenantId, sessionId, turnId);
        TurnRecord turn = locked.turn();
        long now = clock.millis();
        String diagnostic = AgentStateStore.RUNTIME_RECOVERY_BLOCKED.equals(turn.errorCode())
                && turn.errorMessage() != null ? turn.errorMessage() : message;
        return jdbc.update("UPDATE ma_turn SET error_code = ?, error_message = ?,"
                        + " gmt_modified = ?, version = version + 1 WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND dispatch_owner = ?"
                        + " AND dispatch_lease_until >= " + ManagedSchemaTime.SQL_NOW
                        + " AND is_submission_attempted = TRUE AND status IN ('ACCEPTED', 'RUNNING')",
                AgentStateStore.RUNTIME_RECOVERY_BLOCKED, diagnostic, now,
                tenantId, sessionId, turnId, owner) == 1;
    }

    boolean requestRecoveryRecheck(String tenantId, String sessionId, String turnId) {
        storeRows.requireSessionForUpdate(tenantId, sessionId);
        long now = clock.millis();
        return jdbc.update("UPDATE ma_turn SET retry_after = " + ManagedSchemaTime.SQL_NOW + ", gmt_modified = ?,"
                        + " version = version + 1 WHERE tenant_id = ? AND session_id = ?"
                        + " AND turn_id = ? AND (retry_after IS NULL OR retry_after > " + ManagedSchemaTime.SQL_NOW + ")"
                        + " AND (status = 'CANCELLING' OR status IN ('ACCEPTED', 'RUNNING')"
                        + " AND error_code = ?)",
                now, tenantId, sessionId, turnId,
                AgentStateStore.RUNTIME_RECOVERY_BLOCKED) == 1
                || jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND (status = 'CANCELLING'"
                        + " OR status IN ('ACCEPTED', 'RUNNING') AND error_code = ?)",
                        Long.class, tenantId, sessionId, turnId,
                        AgentStateStore.RUNTIME_RECOVERY_BLOCKED) == 1;
    }

    boolean parkTurnForRuntimeRecovery(String tenantId,
            String sessionId, String turnId, String owner, String message,
            long recheckDelayMillis) {
        // D7-2: the park keeps the Turn active so its input stays unsettled.
        // Only a proven cancel may settle it; the recheck drives that cancel.
        return jdbc.update("UPDATE ma_turn SET error_code = ?,"
                        + " error_message = ?, retry_after = " + ManagedSchemaTime.SQL_NOW + " + ?,"
                        + " dispatch_owner = NULL, dispatch_lease_until = NULL,"
                        + " gmt_modified = ?, version = version + 1 WHERE"
                        + " tenant_id = ? AND session_id = ? AND turn_id = ? AND"
                        + " dispatch_owner = ? AND dispatch_lease_until >= " + ManagedSchemaTime.SQL_NOW
                        + " AND status IN ('ACCEPTED', 'RUNNING')",
                AgentStateStore.RUNTIME_RECOVERY_BLOCKED, message, recheckDelayMillis,
                clock.millis(), tenantId, sessionId, turnId, owner) == 1;
    }

    void deferTurnRetry(String tenantId, String sessionId, String turnId, String owner, long retryDelayMillis) {
        scheduleTurnRetry(tenantId, sessionId, turnId, owner, retryDelayMillis,
                false);
    }

    void scheduleTurnRetry(String tenantId, String sessionId,
            String turnId, String owner, long retryDelayMillis,
            boolean budgetExempt) {
        jdbc.update("UPDATE ma_turn SET retry_count = retry_count"
                        + " + 1, consecutive_failures = consecutive_failures"
                        + " + 1, budget_exempt_failures ="
                        + " budget_exempt_failures + ?, retry_after = " + ManagedSchemaTime.SQL_NOW + " + ?,"
                        + " dispatch_owner = NULL, dispatch_lease_until ="
                        + " NULL, gmt_modified = ?, version = version + 1 WHERE"
                        + " tenant_id = ? AND session_id = ? AND turn_id = ?"
                        + " AND dispatch_owner = ? AND status IN ('ACCEPTED',"
                        + " 'RUNNING', 'CANCELLING')",
                budgetExempt ? 1 : 0, retryDelayMillis, clock.millis(), tenantId,
                sessionId, turnId, owner);
    }

    boolean bindHarness(String tenantId, String sessionId, String turnId, String owner, String harnessBootId) {
        var locked = storeRows.requireSessionTurnForUpdate(tenantId, sessionId, turnId);
        SessionRecord session = locked.session();
        TurnRecord turn = locked.turn();
        long now = clock.millis();
        if (!AgentStoreRows.ACTIVE_TURN_STATES.contains(turn.status())
                || !storeRows.holdsTurnLease(turn, owner)) {
            return false;
        }
        if (harnessBootId.equals(session.harnessBootId())) {
            return true;
        }
        if (session.harnessBootId() != null
                && (turn.submissionAttempted()
                        || turn.harnessEventEpoch() != null)) {
            return false;
        }
        jdbc.update("UPDATE ma_session SET harness_boot_id = ?,"
                        + " gmt_modified = ?, version = version + 1 WHERE"
                        + " tenant_id = ? AND session_id = ?",
                harnessBootId, now, tenantId, sessionId);
        return true;
    }

    boolean bindRecoveredHarness(String tenantId, String sessionId,
            String turnId, String owner, String expectedHarnessBootId,
            String harnessBootId) {
        var locked = storeRows.requireSessionTurnForUpdate(tenantId, sessionId, turnId);
        SessionRecord session = locked.session();
        TurnRecord turn = locked.turn();
        long now = clock.millis();
        if (!AgentStoreRows.ACTIVE_TURN_STATES.contains(turn.status())
                || !turn.submissionAttempted()
                || turn.harnessEventEpoch() == null
                || !storeRows.holdsTurnLease(turn, owner)) {
            return false;
        }
        if (harnessBootId.equals(session.harnessBootId())) {
            return true;
        }
        if (!Objects.equals(expectedHarnessBootId,
                session.harnessBootId())) {
            return false;
        }
        int updated = jdbc.update("UPDATE ma_session SET"
                        + " harness_boot_id = ?, gmt_modified = ?, version ="
                        + " version + 1 WHERE tenant_id = ? AND session_id"
                        + " = ? AND harness_boot_id = ?",
                harnessBootId, now, tenantId, sessionId,
                expectedHarnessBootId);
        return updated == 1;
    }

    void markSubmissionAttempted(String tenantId, String sessionId, String turnId, String owner) {
        long now = clock.millis();
        int updated = jdbc.update("UPDATE ma_turn SET"
                        + " is_submission_attempted = TRUE, gmt_modified = ?,"
                        + " version = version + 1 WHERE tenant_id = ? AND"
                        + " session_id = ? AND turn_id = ? AND"
                        + " dispatch_owner = ? AND dispatch_lease_until"
                        + " >= " + ManagedSchemaTime.SQL_NOW + " AND harness_event_epoch IS NULL",
                now, tenantId, sessionId, turnId, owner);
        if (updated != 1) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
    }

    /**
     * G3: back out a submission mark whose attempt carries no event epoch, so a new Harness
     * generation may bind and re-submit. A null epoch only proves the admission REPLY never landed:
     * a settled old-generation admission replays idempotently on the journal's commandId when the
     * Turn re-submits, while one still unsettled answers the resubmit with the coded
     * duplicate-admission 409 — the caller adopts the attach's epoch and streams instead of
     * withdrawing again (R10-4). Refuses under the same lease guards as the mark.
     */
    boolean withdrawSubmissionAttempted(String tenantId, String sessionId, String turnId, String owner) {
        long now = clock.millis();
        int updated = jdbc.update("UPDATE ma_turn SET"
                        + " is_submission_attempted = FALSE, gmt_modified = ?,"
                        + " version = version + 1 WHERE tenant_id = ? AND"
                        + " session_id = ? AND turn_id = ? AND"
                        + " dispatch_owner = ? AND dispatch_lease_until"
                        + " >= " + ManagedSchemaTime.SQL_NOW + " AND is_submission_attempted = TRUE AND"
                        + " harness_event_epoch IS NULL AND status IN"
                        + " ('ACCEPTED','RUNNING','CANCELLING')",
                now, tenantId, sessionId, turnId, owner);
        return updated == 1;
    }

    void recordAdmission(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long lastEventId) {
        // Lock the session row before the turn row: every writer must take
        // the two in this order or InnoDB deadlocks against the
        // session-first paths (e.g. insertCancelCommand).
        storeRows.lockSession(tenantId, sessionId);
        long now = clock.millis();
        // The admission proves coordination made progress, so the retry
        // budget restarts: it counts consecutive failures without progress.
        // retry_count is not reset — it paces the backoff, which must keep
        // growing across a crash loop that keeps making progress (review
        // round 8, R8-3).
        int updated = jdbc.update("UPDATE ma_turn SET status ="
                        + " CASE WHEN status = 'CANCELLING' THEN status ELSE"
                        + " 'RUNNING' END, harness_event_epoch = ?,"
                        + " harness_last_event_id = ?, harness_last_delta_id = 0,"
                        + " consecutive_failures = 0,"
                        + " budget_exempt_failures = 0,"
                        + " gmt_modified = ?,"
                        + " version = version + 1 WHERE tenant_id = ? AND"
                        + " session_id = ? AND turn_id = ? AND"
                        + " dispatch_owner = ? AND dispatch_lease_until"
                        + " >= " + ManagedSchemaTime.SQL_NOW,
                eventEpoch, lastEventId, now, tenantId, sessionId, turnId,
                owner);
        if (updated != 1) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
        int sessionUpdated = jdbc.update("UPDATE ma_session SET harness_event_epoch ="
                        + " ?, harness_last_event_id = ?, gmt_modified = ?,"
                        + " version = version + 1 WHERE tenant_id = ? AND"
                        + " session_id = ?",
                eventEpoch, lastEventId, now, tenantId, sessionId);
        if (sessionUpdated != 1) {
            throw new IllegalStateException("Session disappeared");
        }
        if (!eventJournal.hasEventType(tenantId, sessionId, turnId, "turn.started")) {
            eventJournal.appendEvent(tenantId, sessionId, turnId, "turn.started",
                    Map.of("turnId", turnId), false, null, now);
        }
        sessionCommands.settleTurnCommands(tenantId, sessionId, turnId, now);
    }

    void recordRecoveryAdmission(String tenantId, String sessionId,
            String turnId, String owner, String expectedTurnEventEpoch,
            String expectedSessionEventEpoch, String eventEpoch,
            long lastEventId) {
        var locked = storeRows.requireSessionTurnForUpdate(tenantId, sessionId, turnId);
        SessionRecord session = locked.session();
        TurnRecord turn = locked.turn();
        long now = clock.millis();
        if (!AgentStoreRows.ACTIVE_TURN_STATES.contains(turn.status())
                || !storeRows.holdsTurnLease(turn, owner)) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
        if (eventEpoch.equals(turn.harnessEventEpoch()) && turn.harnessLastEventId() != null
                && turn.harnessLastEventId() >= lastEventId) {
            AgentTurnHandOff.clearHarnessBlock(jdbc, turn, now);
            return;
        }
        if (!turn.submissionAttempted()
                || !Objects.equals(expectedTurnEventEpoch,
                        turn.harnessEventEpoch())
                || !Objects.equals(expectedSessionEventEpoch,
                        session.harnessEventEpoch())) {
            throw new IllegalStateException(
                    "Hosted Harness recovery epoch changed");
        }
        // The recovery admission proves coordination made progress, so the
        // retry budget restarts: it counts consecutive failures without
        // progress. retry_count is not reset — it paces the backoff (review
        // round 8, R8-3).
        int updated = jdbc.update("UPDATE ma_turn SET status ="
                        + " CASE WHEN status = 'CANCELLING' THEN status ELSE"
                        + " 'RUNNING' END," + AgentTurnHandOff.CLEAR_HARNESS_BLOCK + " harness_event_epoch = ?,"
                        + " harness_last_event_id = ?, harness_last_delta_id = 0,"
                        + " consecutive_failures = 0,"
                        + " budget_exempt_failures = 0,"
                        + " gmt_modified = ?,"
                        + " version = version + 1 WHERE tenant_id = ? AND"
                        + " session_id = ? AND turn_id = ? AND"
                        + " dispatch_owner = ? AND dispatch_lease_until"
                        + " >= " + ManagedSchemaTime.SQL_NOW + " AND (harness_event_epoch = ? OR"
                        + " (harness_event_epoch IS NULL AND ? IS NULL))",
                eventEpoch, lastEventId, now, tenantId, sessionId, turnId,
                owner, expectedTurnEventEpoch, expectedTurnEventEpoch);
        if (updated != 1) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
        int sessionUpdated = jdbc.update("UPDATE ma_session SET harness_event_epoch ="
                        + " ?, harness_last_event_id = ?, gmt_modified = ?,"
                        + " version = version + 1 WHERE tenant_id = ? AND"
                        + " session_id = ? AND (harness_event_epoch = ? OR"
                        + " (harness_event_epoch IS NULL AND ? IS NULL))",
                eventEpoch, lastEventId, now, tenantId, sessionId,
                expectedSessionEventEpoch, expectedSessionEventEpoch);
        if (sessionUpdated != 1) {
            throw new IllegalStateException(
                    "Hosted Harness recovery epoch changed");
        }
        sessionCommands.settleTurnCommands(tenantId, sessionId, turnId, now);
    }

    void handOverTurn(String tenantId, String sessionId, String turnId, String owner,
            String harnessBootId) {
        TurnRecord turn = storeRows.requireSessionTurnForUpdate(tenantId, sessionId, turnId, true).turn();
        if (!storeRows.holdsTurnLease(turn, owner)) {
            return;
        }
        // The key that retractContinuationOutput checks before it blanks this Harness's output.
        String reconciliationKey = "reconcile:" + harnessBootId + ":"
                + turn.harnessEventEpoch() + ":" + turnId;
        if (!eventJournal.hasSourceEvent(tenantId, sessionId, reconciliationKey)) {
            eventJournal.appendEvent(tenantId, sessionId, turnId, "stream.reconciled",
                    Map.of(), false, reconciliationKey, clock.millis());
        }
        releaseTurnLease(tenantId, sessionId, turnId, owner);
    }

    void retractContinuationOutput(String tenantId, String sessionId,
            String turnId, String owner, String harnessBootId, String eventEpoch) {
        TurnRebuildPreparation.retractContinuationOutput(turnTx, jdbc, storeRows, eventJournal,
                messageProjection, tenantId, sessionId, turnId, harnessBootId, eventEpoch,
                prepared -> retractContinuationOutputLocked(tenantId, sessionId, turnId, owner,
                        harnessBootId, eventEpoch, prepared));
    }

    private void retractContinuationOutputLocked(String tenantId, String sessionId,
            String turnId, String owner, String harnessBootId, String eventEpoch, PreparedBatch prepared) {
        var locked = storeRows.requireSessionTurnForUpdate(tenantId, sessionId, turnId, true);
        TurnRecord turn = locked.turn();
        long now = clock.millis();
        if (!AgentStoreRows.ACTIVE_TURN_STATES.contains(turn.status()) || !storeRows.holdsTurnLease(turn, owner)) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
        if (harnessBootId.isBlank() || eventEpoch.isBlank()) {
            throw new IllegalArgumentException("continuation owner is missing");
        }
        String sourcePrefix = harnessBootId + ":" + eventEpoch + ":";
        String reconciliationKey = "reconcile:" + sourcePrefix + turnId;
        TurnDeltaReconciliation.retractMatchingDeltas(jdbc, storeRows, eventJournal, messageProjection,
                tenantId, sessionId, turnId, reconciliationKey,
                event -> event.sourceKey() != null && event.sourceKey().startsWith(sourcePrefix),
                now, prepared);
    }

    /**
     * In-band sibling of {@link #retractContinuationOutput} (#13319): a restarted model attempt on
     * the live Harness retracts the published prefix of the message it replaces. The range is keyed
     * by the journal sequence of the message's first delta, which the Harness reports as {@code
     * fromSourceId}; only deltas of the current in-flight message carry source ids at or after it,
     * so earlier committed rounds stay. The cursor advances past the retraction event in the same
     * transaction whether or not the retraction applied, so a crash cannot re-deliver it.
     */
    void retractHarnessTurnOutput(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long fromSourceId, long retractionSourceId, String sourceBootId,
            String sourceEventEpoch, Long throughSourceId) {
        retractHarnessTurnOutput(tenantId, sessionId, turnId, owner, eventEpoch,
                fromSourceId, retractionSourceId, sourceBootId, sourceEventEpoch,
                throughSourceId, null);
    }

    void retractHarnessTurnOutput(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long fromSourceId, long retractionSourceId, String sourceBootId,
            String sourceEventEpoch, Long throughSourceId, String messageId) {
        boolean bounded = throughSourceId != null;
        if (bounded && (sourceBootId == null || sourceEventEpoch == null
                || fromSourceId < 1 || throughSourceId < fromSourceId || throughSourceId >= retractionSourceId)) {
            throw new IllegalArgumentException("Invalid bounded Hosted retraction");
        }
        TurnRebuildPreparation.retractHarnessTurnOutput(turnTx, jdbc, storeRows, eventJournal,
                messageProjection, tenantId, sessionId, turnId, eventEpoch, fromSourceId,
                sourceBootId, sourceEventEpoch, throughSourceId, messageId,
                prepared -> retractHarnessTurnOutputLocked(tenantId, sessionId, turnId, owner, eventEpoch,
                        fromSourceId, retractionSourceId, sourceBootId, sourceEventEpoch, throughSourceId,
                        messageId, bounded, prepared));
    }

    private void retractHarnessTurnOutputLocked(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch, long fromSourceId, long retractionSourceId,
            String sourceBootId, String sourceEventEpoch, Long throughSourceId, String messageId,
            boolean bounded, PreparedBatch prepared) {
        var locked = storeRows.requireSessionTurnForUpdate(tenantId, sessionId, turnId, true);
        SessionRecord session = locked.session();
        TurnRecord turn = locked.turn();
        long now = clock.millis();
        if (!storeRows.holdsTurnLease(turn, owner)) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
        if (!eventEpoch.equals(turn.harnessEventEpoch())) {
            throw new IllegalStateException("Hosted Harness event epoch changed");
        }
        String sourcePrefix = (bounded ? sourceBootId : session.harnessBootId()) + ":"
                + (bounded ? sourceEventEpoch : eventEpoch) + ":";
        String reconciliationKey = "reconcile:inband:" + sourcePrefix + turnId
                + ":" + fromSourceId + (bounded ? ":" + throughSourceId : "")
                + (messageId != null ? ":" + messageId : "");
        TurnDeltaReconciliation.retractDeltas(jdbc, storeRows, eventJournal, messageProjection,
                tenantId, sessionId, turnId, sourcePrefix, reconciliationKey, bounded,
                fromSourceId, throughSourceId, messageId, now, prepared);
        int updated = updateHarnessCursor(tenantId, sessionId, turnId, owner,
                eventEpoch, retractionSourceId, turn.harnessLastDeltaId(), now);
        if (updated != 1) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
    }

    void recordHarnessEvents(String tenantId, String sessionId, String turnId,
            String owner, String eventEpoch, List<HarnessEvent> events) {
        if (events.isEmpty()) {
            return;
        }
        TurnRebuildPreparation.recordHarnessEvents(turnTx, jdbc, storeRows, eventJournal,
                messageProjection, tenantId, sessionId, turnId, events,
                prepared -> recordHarnessEventsLocked(tenantId, sessionId, turnId, owner,
                        eventEpoch, events, prepared));
    }

    private void recordHarnessEventsLocked(String tenantId, String sessionId, String turnId,
            String owner, String eventEpoch, List<HarnessEvent> events, PreparedBatch prepared) {
        var locked = storeRows.requireIngestTurnForUpdate(tenantId, sessionId, turnId,
                events.stream().anyMatch(event -> event.projection() != null || event.textReconciliation() != null),
                events.stream().anyMatch(event -> event.projection() != null && event.projection().terminal()));
        TurnRecord turn = locked.turn();
        if (!owner.equals(turn.dispatchOwner()) || turn.dispatchLeaseUntil() == null) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
        if (!eventEpoch.equals(turn.harnessEventEpoch())) {
            requireLeaseLive(turn, owner);
            throw new IllegalStateException("Hosted Harness event epoch changed");
        }
        long lastSourceId = turn.harnessLastEventId() == null ? 0 : turn.harnessLastEventId();
        long lastDeltaId = turn.harnessLastDeltaId();
        List<HarnessEvent> accepted = new ArrayList<>();
        for (HarnessEvent event : events) {
            if (event.ephemeralDelta()) {
                if (event.sourceId() >= lastSourceId && event.deltaId() > lastDeltaId) {
                    accepted.add(event);
                    lastDeltaId = event.deltaId();
                }
            } else if (event.sourceId() > lastSourceId) {
                accepted.add(event);
                lastSourceId = event.sourceId();
            }
        }
        if (accepted.isEmpty()) {
            requireLeaseLive(turn, owner);
            return;
        }
        long now = clock.millis();
        HarnessEvent terminal = null;
        for (int index = 0; index < accepted.size(); index++) {
            HarnessEvent event = accepted.get(index);
            if (event.projection() != null && event.projection().terminal()) {
                if (terminal != null || index != accepted.size() - 1) {
                    requireLeaseLive(turn, owner);
                    throw new IllegalArgumentException("Terminal Harness event must end the batch");
                }
                terminal = event;
            }
        }
        int updated = terminal == null
                ? updateHarnessCursor(tenantId, sessionId, turnId, owner,
                        eventEpoch, lastSourceId, lastDeltaId, now)
                : completeHarnessTurn(tenantId, sessionId, turnId, owner,
                        eventEpoch, lastSourceId, lastDeltaId, terminal.projection(), now);
        if (updated != 1) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
        List<HarnessEvent> projected = TurnDeltaReconciliation.reconcileProjectedEvents(
                jdbc, storeRows, eventJournal, messageProjection,
                tenantId, sessionId, turnId, accepted, now, prepared);
        List<EventRecord> committed = eventJournal.appendEvents(tenantId, sessionId,
                turnId, lastSourceId, locked.lastSequence(), projected, now);
        if (terminal != null) {
            sessionCommands.settleTurnCommands(tenantId, sessionId, turnId, now);
        }
        eventJournal.publishAfterCommit(committed);
    }

    private void requireLeaseLive(TurnRecord turn, String owner) {
        if (!storeRows.holdsTurnLease(turn, owner)) {
            throw new IllegalStateException("Turn dispatch lease was lost");
        }
    }

    // Only a terminal event recorded from the Harness journal carries a
    // source key; the ones Java writes when it fails or cancels a Turn
    // itself have none.
    boolean isHarnessSettledPrompt(String tenantId, String sessionId, String promptId) {
        List<Boolean> terminal = jdbc.queryForList("SELECT e.source_key IS NOT NULL FROM ma_turn t"
                        + " JOIN ma_public_event e ON e.tenant_id = t.tenant_id AND e.session_id = t.session_id"
                        + " AND e.turn_id = t.turn_id WHERE t.tenant_id = ? AND t.session_id = ? AND t.prompt_id = ?"
                        + " AND e.stream_kind = 'SESSION' AND e.is_terminal = 1"
                        + " ORDER BY e.sequence_id DESC LIMIT 1",
                Boolean.class, tenantId, sessionId, promptId);
        return !terminal.isEmpty() && terminal.getFirst();
    }

    int updateHarnessCursor(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long lastSourceId, long lastDeltaId, long now) {
        // Journaling new events proves coordination made progress, so the
        // retry budget restarts: it counts consecutive failures without
        // progress. retry_count is not reset — it paces the backoff (review
        // round 8, R8-3).
        // A Harness that pushes its events has no renewal timer, so the
        // write that records a push also renews its lease.
        return jdbc.update("UPDATE ma_turn SET"
                        + " harness_event_epoch = ?,"
                        + " harness_last_event_id = ?, harness_last_delta_id = ?,"
                        + " consecutive_failures = 0,"
                        + " budget_exempt_failures = 0,"
                        + " dispatch_lease_until = CASE WHEN dispatch_owner LIKE '"
                        + AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX + "%' THEN "
                        + ManagedSchemaTime.SQL_NOW + " + ? ELSE dispatch_lease_until END,"
                        + " gmt_modified = ?,"
                        + " version = version + 1 WHERE tenant_id = ? AND"
                        + " session_id = ? AND turn_id = ? AND"
                        + " dispatch_owner = ? AND dispatch_lease_until"
                        + " >= " + ManagedSchemaTime.SQL_NOW,
                eventEpoch, lastSourceId, lastDeltaId, leaseDuration.toMillis(), now,
                tenantId, sessionId, turnId, owner);
    }

    int completeHarnessTurn(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long lastSourceId, long lastDeltaId, ProjectedEvent terminal, long now) {
        return jdbc.update("UPDATE ma_turn SET"
                        + " harness_event_epoch = ?,"
                        + " harness_last_event_id = ?, harness_last_delta_id = ?,"
                        + " status = ?,"
                        + " error_code = ?, error_message = ?,"
                        + " completed_at = ?, gmt_modified = ?,"
                        + " dispatch_owner = NULL,"
                        + " dispatch_lease_until = NULL, version ="
                        + " version + 1 WHERE tenant_id = ? AND"
                        + " session_id = ? AND turn_id = ? AND"
                        + " dispatch_owner = ? AND dispatch_lease_until"
                        + " >= " + ManagedSchemaTime.SQL_NOW,
                eventEpoch, lastSourceId, lastDeltaId, terminal.terminalStatus(),
                terminal.errorCode(), terminal.errorMessage(), now, now,
                tenantId, sessionId, turnId, owner);
    }

    boolean cancelUnadmittedTurn(String tenantId, String sessionId, String turnId, String owner) {
        SessionRecord session = storeRows.requireSessionForUpdate(tenantId, sessionId);
        TurnRecord turn = storeRows.requireTurn(tenantId, sessionId, turnId);
        if (!"CANCELLING".equals(turn.status())
                || !owner.equals(turn.dispatchOwner())
                || turn.harnessEventEpoch() != null
                || !turn.submissionAttempted()) {
            return false;
        }
        var heads = WorkspaceOperations.rows(jdbc,
                "SELECT tenant_id, session_id, state, writer_lease_until, writer_boot_epoch, "
                        + HeadLiveness.bootLeaseColumn("ma_session_head") + " FROM ma_session_head WHERE tenant_id = ? AND harness_session_id = ?"
                        + " AND head_kind = 'MANAGED_SESSION' FOR UPDATE",
                tenantId, sessionId);
        long now = storeRows.lifecycleDatabaseTime();
        if (heads.size() != 1 || !tenantId.equals(heads.getFirst().get("tenant_id"))
                || !sessionId.equals(heads.getFirst().get("session_id"))
                || !("SEALED".equals(heads.getFirst().get("state"))
                        || "ACTIVE".equals(heads.getFirst().get("state"))
                                && heads.getFirst().get("writer_lease_until") instanceof Number
                                && !HeadLiveness.writerLive(heads.getFirst(), now))) {
            return false;
        }
        // The locked, fenced writer cannot admit a late HTTP request. Even an
        // idle journal may contain this prompt's completed admission: replay
        // its real result instead of replacing it with cancellation. Owed
        // cleanup stays protected and does not prevent cancelling an unadmitted turn.
        Set<String> accepted;
        try {
            accepted = JdbcWorkspaceLifecycleStore.requireIdleJournal(jdbc, objectMapper,
                    tenantId, sessionId, true,
                    WorkspaceToolProfiles.lifecycleProtocol(session.toolProfile()) == 2, packs);
        } catch (ManagedAgentException unverified) {
            return false;
        }
        if (accepted.contains(turn.promptId()) || !withdrawSubmissionAttempted(tenantId, sessionId, turnId, owner)) {
            return false;
        }
        cancelBeforeAdmission(tenantId, sessionId, turnId, owner);
        return "CANCELLED".equals(storeRows.requireTurn(tenantId, sessionId, turnId).status());
    }

    void cancelBeforeAdmission(String tenantId, String sessionId, String turnId, String owner) {
        // Session-row lock first; see recordAdmission.
        storeRows.requireSessionForUpdate(tenantId, sessionId);
        TurnRecord turn = storeRows.requireTurn(tenantId, sessionId, turnId);
        if (!owner.equals(turn.dispatchOwner())
                || turn.harnessEventEpoch() != null
                || turn.submissionAttempted()) {
            return;
        }
        long now = clock.millis();
        int updated = jdbc.update("UPDATE ma_turn SET status ="
                        + " 'CANCELLED',"
                        + " completed_at = ?, gmt_modified = ?,"
                        + " dispatch_owner = NULL,"
                        + " dispatch_lease_until = NULL, version ="
                        + " version + 1 WHERE tenant_id = ? AND"
                        + " session_id = ? AND turn_id = ? AND"
                        + " dispatch_owner = ? AND dispatch_lease_until >= " + ManagedSchemaTime.SQL_NOW
                        + " AND is_submission_attempted = FALSE",
                now, now, tenantId, sessionId, turnId, owner);
        if (updated != 1) {
            return;
        }
        JdbcHarnessPlacementStore.withdrawDemand(jdbc, tenantId, sessionId);
        eventJournal.appendEvent(tenantId, sessionId, turnId, "turn.cancelled",
                Map.of("turnId", turnId), true, null, now);
        sessionCommands.settleTurnCommands(tenantId, sessionId, turnId, now);
    }

    void failTurn(String tenantId, String sessionId, String turnId, String owner, String code, String message) {
        settleFailedTurn(tenantId, sessionId, turnId, owner, code, message, true);
    }

    void failWorktreeInitialTurns(String tenantId, String sessionId, String code) {
        storeRows.requireSessionForUpdate(tenantId, sessionId);
        if (jdbc.queryForList("SELECT 1 FROM ma_session_worktree WHERE tenant_id = ? AND session_id = ?"
                + " AND state IN ('FAILED', 'BLOCKED') FOR UPDATE", Integer.class, tenantId, sessionId).isEmpty()) {
            return;
        }
        long now = clock.millis();
        String message = "The Session worktree could not be prepared.";
        List<String> turns = jdbc.queryForList("SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " AND status = 'ACCEPTED' AND is_submission_attempted = FALSE FOR UPDATE", String.class, tenantId, sessionId);
        for (String turnId : turns) {
            jdbc.update("UPDATE ma_turn SET status = 'FAILED', error_code = ?, error_message = ?, completed_at = ?,"
                    + " gmt_modified = ?, dispatch_owner = NULL, dispatch_lease_until = NULL, version = version + 1"
                    + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ? AND status = 'ACCEPTED'"
                    + " AND is_submission_attempted = FALSE", code, message, now, now, tenantId, sessionId, turnId);
            eventJournal.appendEvent(tenantId, sessionId, turnId, "turn.failed", Map.of("code", code, "message", message), true, null, now);
            sessionCommands.settleTurnCommands(tenantId, sessionId, turnId, now);
        }
    }

    boolean failRecoveryBlockedTurn(String tenantId, String sessionId, String turnId, String owner, String message) {
        return settleFailedTurn(tenantId, sessionId, turnId, owner,
                "managed_runtime_recovery_blocked", message, false);
    }

    boolean settleFailedTurn(String tenantId, String sessionId, String turnId, String owner, String code, String message, boolean allowCancelling) {
        // Session-row lock first; see recordAdmission.
        storeRows.requireSessionForUpdate(tenantId, sessionId);
        TurnRecord turn = storeRows.requireTurn(tenantId, sessionId, turnId);
        if (!owner.equals(turn.dispatchOwner())
                || !AgentStoreRows.ACTIVE_TURN_STATES.contains(turn.status())
                || !allowCancelling && "CANCELLING".equals(turn.status())) {
            return false;
        }
        long now = clock.millis();
        int updated = jdbc.update("UPDATE ma_turn SET status ="
                        + " 'FAILED',"
                        + " error_code = ?, error_message = ?, completed_at ="
                        + " ?, gmt_modified = ?, dispatch_owner = NULL,"
                        + " dispatch_lease_until = NULL, version = version +"
                        + " 1 WHERE tenant_id = ? AND session_id = ? AND"
                        + " turn_id = ? AND dispatch_owner = ? AND status IN"
                        + (allowCancelling ? " ('ACCEPTED', 'RUNNING', 'CANCELLING') AND"
                                : " ('ACCEPTED', 'RUNNING') AND")
                        + " dispatch_lease_until >= " + ManagedSchemaTime.SQL_NOW,
                code, message, now, now, tenantId, sessionId, turnId, owner);
        if (updated != 1) {
            return false;
        }
        // A submitted Turn can leave state that only a later open settles.
        if (!turn.submissionAttempted()) {
            JdbcHarnessPlacementStore.withdrawDemand(jdbc, tenantId, sessionId);
        }
        eventJournal.appendEvent(tenantId, sessionId, turnId, "turn.failed",
                Map.of("code", code, "message", message), true, null, now);
        sessionCommands.settleTurnCommands(tenantId, sessionId, turnId, now);
        return true;
    }
}
