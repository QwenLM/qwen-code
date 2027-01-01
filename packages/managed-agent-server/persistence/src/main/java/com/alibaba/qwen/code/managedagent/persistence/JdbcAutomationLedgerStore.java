package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.repository.AutomationShards;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;

/**
 * H6b: the JDBC side of the automation runtime — the V57 ledgers (the definition mirror with its
 * lease and watermark, the occurrence decisions, the public command replay) and the small reads the
 * scanner and service need from the Session store. No row here is a journal fact: the Session
 * journal's schedule and automation_run chains stay the authority. Schedule definitions are
 * projected in the same transaction as their journal commit.
 *
 * <p>Every occurrence write names the lease its writer holds: the insert selects its row from the
 * definition row the holder leases, and each settle is conditioned on that same holder and fence.
 * Neither checks the lease's expiry: a writer whose lease lapsed can still write until another
 * claims the definition, and that claim moves the fence, so from then on the earlier holder cannot
 * record or settle a decision.
 */
@Repository
public class JdbcAutomationLedgerStore implements AutomationLedgerStore {
    /** The mirror's terminal task states, as the projection maps them. */
    private static final Set<String> TERMINAL_MIRROR_STATES = Set.of(
            "completed", "failed", "cancelled");
    private static final int RUN_READ_BATCH_SIZE = 256;

    private record RunIdentity(String sessionId, String runId) { }

    private final JdbcTemplate jdbc;
    private final TransactionTemplate commands;
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;

    @Autowired(required = false)
    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    public JdbcAutomationLedgerStore(JdbcTemplate jdbc) {
        this(jdbc, new DataSourceTransactionManager(Objects.requireNonNull(jdbc.getDataSource())));
    }

    @Autowired
    public JdbcAutomationLedgerStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") @Nullable PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.commands = new TransactionTemplate(manager != null
                ? manager : new DataSourceTransactionManager(Objects.requireNonNull(jdbc.getDataSource())));
        this.commands.setTimeout(10);
    }

    /**
     * The run identity of one occurrence of one definition — the derivation {@code
     * managed-automation-operations.ts} makes, so both sides name the same record (design decision
     * 2).
     */

    /**
     * Each run's mirror task_state by its exact projection PK, in bounded batches keyed to the pair
     * every index on the mirror table leads with.
     */
    private Map<RunIdentity, String> readTaskStates(String tenantId,
            List<RunIdentity> identities) {
        if (identities.isEmpty()) {
            return Map.of();
        }
        Map<RunIdentity, String> byIdentity = new HashMap<>();
        for (int start = 0; start < identities.size(); start += RUN_READ_BATCH_SIZE) {
            int end = Math.min(start + RUN_READ_BATCH_SIZE, identities.size());
            StringBuilder sql = new StringBuilder(
                    "SELECT session_id, record_id,"
                            + " CASE WHEN task_kind IS NOT NULL THEN task_state END AS task_state FROM"
                            + " ma_session_record WHERE ");
            List<Object> args = new ArrayList<>((end - start) * 3);
            for (int index = start; index < end; index += 1) {
                if (index > start) {
                    sql.append(" OR ");
                }
                sql.append("(tenant_id = ? AND session_id = ? AND domain = 'automation_run' AND record_id = ?)");
                args.add(tenantId);
                args.add(identities.get(index).sessionId());
                args.add(identities.get(index).runId());
            }
            for (String[] triple : jdbc.query(sql.toString(),
                    (result, row) -> new String[] {
                            result.getString("session_id"),
                            result.getString("record_id"),
                            result.getString("task_state") },
                    args.toArray())) {
                byIdentity.put(new RunIdentity(triple[0], triple[1]), triple[2]);
            }
        }
        return byIdentity;
    }

    // --- definition mirror ---

    public Optional<ScheduleRow> findSchedule(String tenantId,
            String scheduleId) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.SCHEDULE.columns() + " FROM ma_schedule"
                        + " WHERE tenant_id = ? AND schedule_id = ?", AutomationLedgerRows.SCHEDULE,
                tenantId, scheduleId).stream().findFirst();
    }

    /** Called only by the authoritative record commit, within its SQL transaction. */
    public void projectSchedule(String tenantId, String workspaceId,
            String sessionId, long recordRevision, JsonNode record, long now) {
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException(
                    "Schedule projection requires the journal transaction.");
        }
        ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenantId, sessionId);
        String actorId = jdbc.query("SELECT creator_actor_key FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                (result, row) -> {
                    String actor = result.getString("creator_actor_key");
                    return actor == null ? "" : actor;
                }, tenantId, sessionId).stream().findFirst().orElse("");
        JsonNode limit = record.required("catchUpLimit");
        JsonNode gate = record.required("gate");
        String gateCommand = gate.isTextual() ? gate.textValue() : null;
        ScheduleRow next =
                new ScheduleRow(
                        tenantId,
                        record.required("scheduleId").asText(),
                        sessionId,
                        workspaceId,
                        actorId,
                        recordRevision,
                        record.required("definitionRevision").asLong(),
                        record.required("definitionDigest").asText(),
                        record.required("goal").asText(),
                        record.required("cron").asText(),
                        record.required("timezone").asText(),
                        record.required("sessionMode").asText(),
                        record.required("overlap").asText(),
                        record.required("catchUp").asText(),
                        limit.isNull() ? null : limit.asLong(),
                        record.required("enabled").asBoolean(),
                        ManagedExtensionRecords.isTerminalRunState(
                                        record.required("run").required("state").asText())
                                ? STATE_RETIRED
                                : STATE_LIVE,
                        null,
                        now,
                        null,
                        null,
                        null,
                        null,
                        0,
                        now,
                        now,
                        gateCommand,
                        null,
                        null,
                        0,
                        0,
                        null);
        Optional<ScheduleRow> existing = jdbc.query("SELECT " + ManagedSchemaProjection.SCHEDULE.columns() + " FROM ma_schedule WHERE tenant_id = ? AND schedule_id = ? FOR UPDATE", AutomationLedgerRows.SCHEDULE,
                next.tenantId(), next.scheduleId()).stream().findFirst();
        if (existing.isEmpty()) {
            jdbc.update("INSERT INTO ma_schedule"
                            + " (tenant_id, schedule_id, session_id,"
                            + " workspace_id, actor_id, record_revision,"
                            + " definition_revision, definition_digest, goal,"
                            + " cron, timezone, session_mode, overlap, catch_up,"
                            + " catch_up_limit, is_enabled, state, blocked_reason,"
                            + " armed_at, next_fire_at, watermark_slot, lease_owner,"
                            + " lease_until, fence, gmt_create, gmt_modified,"
                            + " gate, shard_id)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,"
                            + " ?, ?, ?, NULL, ?, NULL, NULL, NULL, NULL, 0, ?, ?, ?, ?)",
                    next.tenantId(), next.scheduleId(), next.sessionId(),
                    next.workspaceId(), next.actorId(), next.recordRevision(),
                    next.definitionRevision(), next.definitionDigest(),
                    next.goal(), next.cron(), next.timezone(),
                    next.sessionMode(), next.overlap(), next.catchUp(),
                    next.catchUpLimit(), next.enabled(), next.state(), now,
                    now, now, next.gate(), AutomationShards.shardFor(next.scheduleId()));
            return;
        }
        ScheduleRow current = existing.get();
        if (!Objects.equals(current.sessionId(), sessionId)
                || !Objects.equals(current.workspaceId(), workspaceId)) {
            throw new ManagedAgentException(409,
                    JdbcManagedExtensionRecordStore.ERROR_REJECTED,
                    "A schedule identity belongs to another Session.");
        }
        if (current.recordRevision() >= next.recordRevision()) {
            return;
        }
        boolean scheduleChanged = !Objects.equals(current.cron(), next.cron())
                || !Objects.equals(current.timezone(), next.timezone());
        long armedAt = (next.enabled() && !current.enabled()) || scheduleChanged
                ? now : current.armedAt();
        Long nextFireAt = next.enabled() && STATE_LIVE.equals(next.state())
                && !scheduleChanged ? current.nextFireAt() : null;
        // A changed or cleared gate starts its status over: the summary
        // described another command.
        boolean gateChanged = !Objects.equals(current.gate(), next.gate());
        jdbc.update("UPDATE ma_schedule SET"
                        + " record_revision = ?, definition_revision = ?,"
                        + " definition_digest = ?, goal = ?, cron = ?,"
                        + " timezone = ?, session_mode = ?, overlap = ?,"
                        + " catch_up = ?, catch_up_limit = ?, is_enabled = ?,"
                        + " state = ?, blocked_reason = NULL, armed_at = ?,"
                        + " next_fire_at = ?, gmt_modified = ?, gate = ?, gate_last_outcome = ?,"
                        + " gate_last_at = ?, gate_quiet_since_delivery = ?,"
                        + " gate_failures = ?, gate_last_error = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND record_revision < ?",
                next.recordRevision(), next.definitionRevision(),
                next.definitionDigest(), next.goal(), next.cron(),
                next.timezone(), next.sessionMode(), next.overlap(),
                next.catchUp(), next.catchUpLimit(), next.enabled(),
                next.state(), armedAt, nextFireAt, now, next.gate(),
                gateChanged ? null : current.gateLastOutcome(),
                gateChanged ? null : current.gateLastAt(),
                gateChanged ? 0 : current.gateQuietSinceDelivery(),
                gateChanged ? 0 : current.gateFailures(),
                gateChanged ? null : current.gateLastError(),
                next.tenantId(), next.scheduleId(), next.recordRevision());
    }

    /**
     * Records how the gate decided one fire on the definition row, under
     * the writer's lease: a delivery clears the counts, a quiet fire counts
     * toward the next delivery, and a failed, blocked or unknown probe grows
     * the failure streak and keeps its detail.
     */
    public boolean recordGateOutcome(ScheduleRow row, long definitionRevision,
            String owner, long fence, String outcome, String detail, long now) {
        boolean delivered = GATE_DELIVERED.equals(outcome);
        boolean quiet = GATE_QUIET.equals(outcome);
        // The counters move from the row as stored, not from `row`: one scan
        // hands the same snapshot to every due slot, so counting from it
        // would let each slot's update overwrite the one before.
        String quietSinceDelivery = delivered ? "0"
                : quiet ? "gate_quiet_since_delivery + 1"
                : "gate_quiet_since_delivery";
        String failures = delivered || quiet ? "0" : "gate_failures + 1";
        String error = delivered || quiet ? null
                : StringUtils.truncate(detail == null ? outcome : detail, 1024);
        return jdbc.update("UPDATE ma_schedule"
                        + " SET gate_last_outcome = ?, gate_last_at = ?,"
                        + " gate_quiet_since_delivery = " + quietSinceDelivery
                        + ", gate_failures = " + failures + ","
                        + " gate_last_error = ?, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND lease_owner = ? AND fence = ?"
                        // Only under the revision the occurrence was pinned
                        // to, whose gate is the one probed: a revision since
                        // reset the status for its own command, and a
                        // replayed answer of an earlier revision's run is
                        // not this one's.
                        + " AND definition_revision = ?",
                outcome, now, error, now,
                row.tenantId(), row.scheduleId(), owner, fence,
                definitionRevision) == 1;
    }

    /**
     * The tenant's definitions in Workspaces the actor may read, newest first: the page is cut
     * after the grant, so no cursor names a definition the caller cannot see.
     */
    public SchedulePage listReadableSchedules(String tenantId, String actorId, ScheduleCursor cursor, int limit) {
        return AutomationScheduleQueries.listReadable(jdbc, AutomationLedgerRows.SCHEDULE, tenantId, actorId, cursor, limit);
    }

    public SchedulePage listSessionSchedules(String tenantId, String sessionId, ScheduleCursor cursor, int limit) {
        return AutomationScheduleQueries.listSession(jdbc, AutomationLedgerRows.SCHEDULE, tenantId, sessionId, cursor, limit);
    }

    public int countLive(String tenantId, String sessionId) {
        return AutomationScheduleQueries.countLive(jdbc, tenantId, sessionId, STATE_LIVE);
    }

    // --- lease, fence, watermark ---

    /** Live, enabled, unblocked definitions whose lease is free or expired. */
    public List<ScheduleRow> findArmed(int limit) {
        return AutomationScheduleQueries.findArmed(jdbc, AutomationLedgerRows.SCHEDULE, STATE_LIVE, limit);
    }

    public AutomationShards schedulerShards(String owner) {
        return AutomationScheduleQueries.schedulerShards(jdbc, owner);
    }

    public void renewScheduler(String owner, long leaseMillis) {
        AutomationScheduleQueries.renewScheduler(jdbc, owner, leaseMillis);
    }

    public List<ScheduleRow> findArmed(long now, int limit, Set<String> excludedKeys,
            Set<String> saturatedTenants, boolean initializeFirst, DueCursor after, AutomationShards shards) {
        return AutomationScheduleQueries.findArmed(jdbc, AutomationLedgerRows.SCHEDULE,
                STATE_LIVE, now, limit, excludedKeys, saturatedTenants, initializeFirst, after, shards);
    }

    @Override
    public DeliveryBacklog deliveryBacklog(long now, long capacity, AutomationShards shards) {
        return AutomationScheduleQueries.deliveryBacklog(jdbc, now, capacity, shards);
    }

    public List<ScheduleRow> findFiringSchedules(long now, int limit, AutomationShards shards) {
        return AutomationScheduleQueries.findFiringSchedules(jdbc, now, limit, shards);
    }

    /** Claims one definition for a scanner. */
    public long claim(String tenantId, String scheduleId, String owner, long leaseMillis, long now) {
        return AutomationScheduleQueries.claim(jdbc, tenantId, scheduleId, owner, leaseMillis, now);
    }

    public void release(String tenantId, String scheduleId, String owner,
            long fence, long now) {
        jdbc.update("UPDATE ma_schedule"
                        + " SET lease_owner = NULL, lease_until = NULL,"
                        + " gmt_modified = ? WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND lease_owner = ? AND fence = ?",
                now, tenantId, scheduleId, owner, fence);
    }

    /**
     * True when the fenced write landed; false once another claim has moved the fence, or when the
     * watermark already covers the slot.
     */
    public boolean advanceWatermark(String tenantId, String scheduleId,
            String owner, long fence, long slot, long now) {
        return jdbc.update("UPDATE ma_schedule"
                        + " SET watermark_slot = ?, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND lease_owner = ? AND fence = ?"
                        + " AND (watermark_slot IS NULL OR watermark_slot < ?)",
                slot, now, tenantId, scheduleId, owner, fence, slot) == 1;
    }

    @Override
    public boolean advanceWatermark(String tenantId, String scheduleId,
            String owner, long fence, long revision, long slot, long nextFireAt, long now) {
        return jdbc.update("UPDATE ma_schedule"
                        + " SET watermark_slot = ?, next_fire_at = ?, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND lease_owner = ? AND fence = ? AND definition_revision = ?"
                        + " AND state = ? AND is_enabled = TRUE AND blocked_reason IS NULL"
                        + " AND (watermark_slot IS NULL OR watermark_slot <= ?)",
                slot, nextFireAt, now, tenantId, scheduleId, owner, fence, revision,
                STATE_LIVE, slot) == 1;
    }

    @Override
    public void block(String tenantId, String scheduleId, String owner,
            long fence, long revision, String reason, long now) {
        jdbc.update("UPDATE ma_schedule"
                        + " SET blocked_reason = ?, next_fire_at = NULL, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ? AND state = ? AND is_enabled = TRUE"
                        + " AND lease_owner = ? AND fence = ? AND definition_revision = ?",
                StringUtils.truncate(Objects.requireNonNull(reason), 1024), now,
                tenantId, scheduleId, STATE_LIVE, owner, fence, revision);
    }

    public void retire(String tenantId, String scheduleId, long now) {
        jdbc.update("UPDATE ma_schedule SET state = ?, next_fire_at = NULL,"
                        + " gmt_modified = ?"
                        + " WHERE tenant_id = ? AND schedule_id = ?",
                STATE_RETIRED, now, tenantId, scheduleId);
    }

    // --- occurrences ---

    /**
     * Records one occurrence decision under the writer's lease unless one exists: the row is
     * selected from the definition row the owner holds, so a writer whose lease another claim has
     * taken inserts nothing, and the unique business key keeps the first decision of a slot. Answers the row
     * now held, or empty if no decision exists and the lease, revision or scheduled admission
     * checks refused the insert.
     */
    public Optional<OccurrenceRow> recordOccurrence(OccurrenceRow row,
            String owner) {
        return commands.execute(status -> {
            ToolPublicationRetentionStore.lockSessionRoot(jdbc, row.tenantId(), row.sessionId());
            boolean terminal = readRunTerminal(row.tenantId(), row.sessionId(), row.runId());
            var trace = tracer.currentContext().orElse(null);
            jdbc.update("INSERT IGNORE INTO ma_schedule_occurrence"
                            + " (tenant_id, schedule_id, occurrence_key, run_id, session_id, slot, trigger_kind,"
                            + " outcome, reason, definition_revision, fence, attempts, next_retry_at, last_error,"
                            + " gmt_create, gmt_modified, is_run_terminal, traceparent, tracestate, shard_id)"
                            + " SELECT s.tenant_id, s.schedule_id, ?, ?, ?, ?, ?, ?, ?, ?, s.fence, 0, 0, NULL,"
                            + " ?, ?, ?, ?, ?, s.shard_id FROM ma_schedule s WHERE s.tenant_id = ? AND s.schedule_id = ?"
                            + " AND s.lease_owner = ? AND s.fence = ?"
                            + " AND (? = 'manual' OR (s.definition_revision = ? AND (? <> 'firing' OR"
                            + " (s.state = 'live' AND s.is_enabled = TRUE AND s.blocked_reason IS NULL))))",
                    row.occurrenceKey(), row.runId(), row.sessionId(), row.slot(),
                    row.trigger(), row.outcome(), row.reason(),
                    row.definitionRevision(), row.createdAt(), row.updatedAt(), terminal ? 1 : 0,
                    trace == null ? null : trace.traceparent(), trace == null ? null : trace.tracestate(),
                    row.tenantId(), row.scheduleId(), owner, row.fence(), row.trigger(),
                    row.definitionRevision(), row.outcome());
            return jdbc.query(AutomationLedgerRows.OCCURRENCE_SELECT + " AND o.occurrence_key = ? FOR UPDATE",
                    AutomationLedgerRows.OCCURRENCE, row.tenantId(), row.scheduleId(), row.occurrenceKey())
                    .stream().findFirst();
        });
    }

    public Optional<OccurrenceRow> findOccurrence(String tenantId,
            String scheduleId, String occurrenceKey) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.SCHEDULE_OCCURRENCE.columns() + " FROM ma_schedule_occurrence"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND occurrence_key = ?", AutomationLedgerRows.OCCURRENCE, tenantId,
                scheduleId, occurrenceKey).stream().findFirst();
    }

    /**
     * A firing row settles into its outcome once the Harness answered; only the holder of the
     * latest claim's owner and fence settles, whether or not its lease has lapsed. True when the
     * write landed.
     */
    public boolean settleOccurrence(String tenantId, String scheduleId,
            String occurrenceKey, String outcome, String reason, String owner,
            long fence, long now) {
        return settleOccurrence(tenantId, scheduleId, occurrenceKey, outcome, reason,
                null, false, owner, fence, now);
    }

    /** A firing row settled with the detail that decided it, in `last_error`. */
    public boolean settleOccurrence(String tenantId, String scheduleId,
            String occurrenceKey, String outcome, String reason,
            String lastError, String owner, long fence, long now) {
        return settleOccurrence(tenantId, scheduleId, occurrenceKey, outcome, reason,
                lastError, true, owner, fence, now);
    }

    private boolean settleOccurrence(String tenantId, String scheduleId,
            String occurrenceKey, String outcome, String reason, String lastError,
            boolean replaceError, String owner, long fence, long now) {
        return Boolean.TRUE.equals(commands.execute(status -> {
            // Discover immutable identity without locking the occurrence before the Session root.
            Optional<RunIdentity> identity = jdbc.query("SELECT session_id, run_id"
                            + " FROM ma_schedule_occurrence WHERE tenant_id = ? AND schedule_id = ?"
                            + " AND occurrence_key = ?",
                    (result, row) -> new RunIdentity(result.getString("session_id"),
                            result.getString("run_id")), tenantId, scheduleId, occurrenceKey)
                    .stream().findFirst();
            if (identity.isEmpty()) {
                return false;
            }
            RunIdentity run = identity.get();
            ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenantId, run.sessionId());
            boolean terminal = readRunTerminal(tenantId, run.sessionId(), run.runId());
            List<Object> args = new ArrayList<>();
            args.add(outcome);
            args.add(reason);
            args.add(now);
            args.add(terminal ? 1 : 0);
            if (replaceError) {
                args.add(StringUtils.truncate(lastError, 1024));
            }
            args.addAll(List.of(tenantId, scheduleId, occurrenceKey, OUTCOME_FIRING,
                    run.sessionId(), run.runId(), tenantId, scheduleId, owner, fence));
            // UPDATE rechecks identity, decision and fence against current rows, not an outer RR snapshot.
            return jdbc.update("UPDATE ma_schedule_occurrence o"
                            + " SET o.outcome = ?, o.reason = ?, o.gmt_modified = ?, o.is_run_terminal = ?"
                            + (replaceError ? ", o.last_error = ?" : "")
                            + " WHERE o.tenant_id = ? AND o.schedule_id = ?"
                            + " AND o.occurrence_key = ? AND o.outcome = ?"
                            + " AND o.session_id = ? AND o.run_id = ?" + AutomationLedgerRows.HELD,
                    args.toArray()) == 1;
        }));
    }

    private boolean readRunTerminal(String tenantId, String sessionId, String runId) {
        return jdbc.query("SELECT task_state FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? AND domain = 'automation_run' AND record_id = ?"
                        + " AND task_kind IS NOT NULL FOR UPDATE",
                (result, row) -> result.getString("task_state"),
                tenantId, sessionId, runId)
                .stream().anyMatch(state -> state != null && TERMINAL_MIRROR_STATES.contains(state));
    }

    /** A firing claim re-pinned to the definition revision now live. */
    public boolean repinOccurrence(String tenantId, String scheduleId,
            String occurrenceKey, long definitionRevision, String owner,
            long fence, long now) {
        return jdbc.update("UPDATE ma_schedule_occurrence o"
                        + " SET o.definition_revision = ?, o.gmt_modified = ?"
                        + " WHERE o.tenant_id = ? AND o.schedule_id = ?"
                        + " AND o.occurrence_key = ? AND o.outcome = ?" + AutomationLedgerRows.HELD,
                definitionRevision, now, tenantId, scheduleId, occurrenceKey,
                OUTCOME_FIRING, tenantId, scheduleId, owner, fence) == 1;
    }

    /** A firing claim whose answer was not obtained: re-driven later. */
    public boolean deferOccurrence(String tenantId, String scheduleId,
            String occurrenceKey, int attempts, long nextRetryAt,
            String lastError, String owner, long fence, long now) {
        String error = StringUtils.truncate(lastError, 1024);
        return jdbc.update("UPDATE ma_schedule_occurrence o"
                        + " SET o.attempts = ?, o.next_retry_at = ?,"
                        + " o.last_error = ?, o.gmt_modified = ?"
                        + " WHERE o.tenant_id = ? AND o.schedule_id = ?"
                        + " AND o.occurrence_key = ? AND o.outcome = ?" + AutomationLedgerRows.HELD,
                attempts, nextRetryAt, error, now, tenantId, scheduleId,
                occurrenceKey, OUTCOME_FIRING, tenantId, scheduleId, owner,
                fence) == 1;
    }

    /** The definition's claims due for re-drive at {@code now}. */
    public List<OccurrenceRow> findFiring(String tenantId, String scheduleId,
            long now) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.SCHEDULE_OCCURRENCE.columns() + " FROM ma_schedule_occurrence"
                        + " WHERE tenant_id = ? AND schedule_id = ?"
                        + " AND outcome = ? AND next_retry_at <= ?"
                        + " ORDER BY gmt_create, occurrence_key", AutomationLedgerRows.OCCURRENCE,
                tenantId, scheduleId, OUTCOME_FIRING, now);
    }

    /**
     * The definition's occurrences whose run is not terminal: firing rows, and fired rows whose run
     * record is still pending or running (a fired row with no visible record counts, so a lag never
     * admits an overlap). Both index ranges are counted in one SQL snapshot; terminal history
     * and the run mirrors are not read.
     */
    public int countActive(String tenantId, String scheduleId) {
        return jdbc.queryForObject("SELECT"
                        + " (SELECT COUNT(*) FROM ma_schedule_occurrence"
                        + " WHERE tenant_id = ? AND schedule_id = ? AND outcome = ?)"
                        + " + (SELECT COUNT(*) FROM ma_schedule_occurrence"
                        + " WHERE tenant_id = ? AND schedule_id = ? AND outcome = ? AND is_run_terminal = 0)",
                Integer.class, tenantId, scheduleId, OUTCOME_FIRING,
                tenantId, scheduleId, OUTCOME_FIRED);
    }

    /**
     * The fired occurrences whose run keeps the overlap admission closed: the same set {@link
     * #countActive} counts behind {@code firing} claims, named with their run ids so the scanner
     * can ask the Harness to reconcile the ones its wake turn died on (oldest first, bounded, so
     * one decision's reconcile fan-out stays small). Only active candidates are paged oldest-first;
     * their mirror states are read in bounded batches of exact PK point lookups.
     */
    public List<OccurrenceView> findBlockingRuns(String tenantId,
            String scheduleId, int limit) {
        List<OccurrenceView> blocking = new ArrayList<>();
        OccurrenceRow cursor = null;
        while (blocking.size() < limit) {
            List<Object> args = new ArrayList<>(List.of(tenantId, scheduleId, OUTCOME_FIRED));
            String after = "";
            if (cursor != null) {
                after = " AND (o.gmt_create > ? OR (o.gmt_create = ? AND o.occurrence_key > ?))";
                args.add(cursor.createdAt());
                args.add(cursor.createdAt());
                args.add(cursor.occurrenceKey());
            }
            args.add(RUN_READ_BATCH_SIZE);
            List<OccurrenceRow> page = jdbc.query(AutomationLedgerRows.OCCURRENCE_SELECT
                            + " AND o.outcome = ? AND o.is_run_terminal = 0" + after
                            + " ORDER BY o.gmt_create, o.occurrence_key LIMIT ?",
                    AutomationLedgerRows.OCCURRENCE, args.toArray());
            if (page.isEmpty()) {
                return blocking;
            }
            Map<RunIdentity, String> states = readTaskStates(tenantId,
                    page.stream()
                            .map(row -> new RunIdentity(row.sessionId(),
                                    row.runId()))
                            .toList());
            for (OccurrenceRow row : page) {
                String state = states.get(new RunIdentity(row.sessionId(), row.runId()));
                if (state == null || !TERMINAL_MIRROR_STATES.contains(state)) {
                    blocking.add(new OccurrenceView(row, state));
                    if (blocking.size() == limit) {
                        return blocking;
                    }
                }
            }
            if (page.size() < RUN_READ_BATCH_SIZE) {
                return blocking;
            }
            cursor = page.getLast();
        }
        return blocking;
    }

    /** Whether a public Turn of the Session has not ended yet. */
    public boolean hasOpenTurn(String tenantId, String sessionId) {
        return !jdbc.queryForList("SELECT 1 FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')"
                        + " LIMIT 1", Integer.class, tenantId, sessionId)
                .isEmpty();
    }

    /** One occurrence with its run's task state, when one committed. */
    public Optional<OccurrenceView> findOccurrenceView(String tenantId,
            String scheduleId, String occurrenceKey) {
        return jdbc.query(AutomationLedgerRows.OCCURRENCE_SELECT + " AND o.occurrence_key = ?",
                AutomationLedgerRows.OCCURRENCE, tenantId, scheduleId, occurrenceKey).stream()
                .findFirst()
                .map(row -> new OccurrenceView(row,
                        readTaskStates(tenantId,
                                List.of(new RunIdentity(row.sessionId(),
                                        row.runId())))
                                .get(new RunIdentity(row.sessionId(), row.runId()))));
    }

    public OccurrencePage listOccurrences(String tenantId, String scheduleId,
            OccurrenceCursor cursor, int limit) {
        List<OccurrenceRow> rows = cursor == null
                ? jdbc.query(AutomationLedgerRows.OCCURRENCE_SELECT + " ORDER BY o.gmt_create DESC,"
                        + " o.occurrence_key DESC LIMIT ?", AutomationLedgerRows.OCCURRENCE,
                        tenantId, scheduleId, limit + 1)
                : jdbc.query(AutomationLedgerRows.OCCURRENCE_SELECT + " AND (o.gmt_create < ? OR"
                        + " (o.gmt_create = ? AND o.occurrence_key < ?))"
                        + " ORDER BY o.gmt_create DESC, o.occurrence_key DESC"
                        + " LIMIT ?", AutomationLedgerRows.OCCURRENCE, tenantId, scheduleId,
                        cursor.createdAt(), cursor.createdAt(),
                        cursor.occurrenceKey(), limit + 1);
        Map<RunIdentity, String> states = readTaskStates(tenantId, rows.stream()
                .map(row -> new RunIdentity(row.sessionId(), row.runId()))
                .toList());
        List<OccurrenceView> views = rows.stream()
                .map(row -> new OccurrenceView(row, states.get(new RunIdentity(row.sessionId(), row.runId()))))
                .toList();
        boolean hasMore = views.size() > limit;
        return new OccurrencePage(hasMore ? views.subList(0, limit) : views,
                hasMore);
    }

    // --- public command replay ---

    public Optional<CommandRow> findCommand(String tenantId,
            String idempotencyKey) {
        return jdbc
                .query(
                        "SELECT " + ManagedSchemaProjection.REQUEST_RECEIPT.columns() + " FROM ma_request_receipt WHERE receipt_key = ? AND namespace = 'AUTOMATION' AND tenant_id = ? AND idempotency_key = ?",
                        (result, row) ->
                                new CommandRow(
                                        result.getString("tenant_id"),
                                        result.getString("idempotency_key"),
                                        result.getString("actor_id"),
                                        result.getString("request_digest"),
                                        result.getString("schedule_id"),
                                        result.getString("result_json")),
                        receiptKey(tenantId, idempotencyKey),
                        tenantId,
                        idempotencyKey)
                .stream()
                .findFirst();
    }

    public void recordCommand(CommandRow command, long now) {
        insertCommand(command, now, command.resultJson());
    }

    /**
     * Claims (tenant, key) for one request before any side effect: the unique business key arbitrates, so
     * only one concurrent or retried caller owns the identity; the row's empty result marks it
     * unanswered. A claim whose requester dies mid-flight stays durable, which is what lets a
     * different request under the same key conflict instead of repeating the side effect.
     */
    public boolean claimCommand(String sessionId, CommandRow command, long now) {
        return Boolean.TRUE.equals(
                commands.execute(status -> insertCommand(command, now, "") == 1));
    }

    /**
     * Fills in the answer of a claim, guarded both ways: only the row's own request writes its
     * answer, and only while it stays unanswered — a late re-driven mutation can neither steal
     * another request's row nor overwrite a completed result.
     */
    public boolean settleCommand(String tenantId, String idempotencyKey,
            String requestDigest, String actorId, String resultJson) {
        return jdbc.update(
                        "UPDATE ma_request_receipt SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", result_json = ?, state = 'COMPLETED' WHERE"
                            + " receipt_key = ? AND namespace = 'AUTOMATION' AND tenant_id = ? AND"
                            + " idempotency_key = ? AND request_digest = ? AND actor_id = ? AND"
                            + " result_json = ''",
                        resultJson,
                        receiptKey(tenantId, idempotencyKey),
                        tenantId,
                        idempotencyKey,
                        requestDigest,
                        actorId)
                > 0;
    }

    /**
     * Releases a claim whose operation the Harness definitively refused: a 4xx answer commits
     * nothing, so the key goes back to its owner rather than burning it — guarded the same way, so
     * only the claim's own unanswered row is ever removed.
     */
    public boolean releaseCommand(String tenantId, String idempotencyKey,
            String requestDigest, String actorId) {
        return jdbc.update(
                        "DELETE FROM ma_request_receipt WHERE receipt_key = ? AND namespace ="
                                + " 'AUTOMATION' AND tenant_id = ? AND idempotency_key = ? AND"
                                + " request_digest = ? AND actor_id = ? AND result_json = ''",
                        receiptKey(tenantId, idempotencyKey),
                        tenantId,
                        idempotencyKey,
                        requestDigest,
                        actorId)
                > 0;
    }

    private static String receiptKey(String tenantId, String idempotencyKey) {
        return ManagedSchemaKeys.receiptKey(ReceiptNamespace.AUTOMATION, tenantId,
                ReceiptScope.TENANT, tenantId, idempotencyKey);
    }

    private int insertCommand(CommandRow command, long now, String result) {
        return jdbc.update(
                "INSERT IGNORE INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind, scope_ref, scope_id, idempotency_key, idempotency_digest, actor_id, request_digest, schedule_id, state, result_json, gmt_create, gmt_modified) VALUES (?, 'AUTOMATION', ?, 'TENANT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                receiptKey(command.tenantId(), command.idempotencyKey()),
                command.tenantId(),
                ManagedSchemaKeys.identity(ManagedIdentityRefs.receiptScopeRef(command.tenantId(), command.tenantId())),
                ManagedSchemaKeys.identity(command.tenantId()),
                command.idempotencyKey(),
                ManagedSchemaKeys.key(command.idempotencyKey()),
                command.actorId(),
                command.requestDigest(),
                command.scheduleId(),
                result.isEmpty() ? "PENDING" : "COMPLETED",
                result,
                now,
                now);
    }

    // --- Session store reads ---

    public String sessionStatus(String tenantId, String sessionId) {
        return jdbc.query("SELECT status FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                (result, row) -> result.getString("status"), tenantId,
                sessionId).stream().findFirst().orElse(null);
    }
}
