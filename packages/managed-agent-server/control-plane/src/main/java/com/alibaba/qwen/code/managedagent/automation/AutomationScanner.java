package com.alibaba.qwen.code.managedagent.automation;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.HarnessConflictCodes;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.OccurrenceRow;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.OccurrenceView;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.ScheduleRow;
import com.alibaba.qwen.code.managedagent.repository.AutomationShards;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.stereotype.Service;

import java.time.ZoneId;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.FutureTask;
import java.util.concurrent.RejectedExecutionException;
import java.util.function.Supplier;

/**
 * H6b: the automation scanner. It discovers candidates and claims them; it
 * never drives a model. Each tick reads atomically committed definitions
 * and claims every armed definition under its lease and
 * fence, derives the slots of the window since the covered watermark on
 * the host tz database, records one decision per slot — fired, skipped or
 * missed, by the overlap and catch-up policies — and fires an occurrence as
 * one idempotent Harness operation whose claim row was durable first. Rows
 * are worked on a bounded pool, so one slow gated fire does not stall the
 * other definitions' rows within a tick; each row claims itself at task
 * start and leases from the claim time (#15418). Direct ticks join their
 * rows for the synchronous contract; scheduled scans submit through a
 * bounded queue and return while row work continues. A
 * claim whose answer was lost is re-driven by later ticks with bounded
 * backoff and, past the bound, recorded unknown — never guessed; a scanner
 * whose lease another claim has taken cannot move the ledger. See
 * docs/design/2026-10-07-managed-automation-runtime.md, decisions 5–8.
 */
@Service
public class AutomationScanner {
    private static final Logger LOG = LoggerFactory
            .getLogger(AutomationScanner.class);
    private static final int SCAN_LIMIT = 100;
    /** Re-drives of one claim before its answer is recorded unknown. */
    static final int MAX_FIRE_ATTEMPTS = 64;
    public static final String TRIGGER_SCHEDULED = "scheduled";
    public static final String TRIGGER_MANUAL = "manual";
    public static final String TRIGGER_CATCH_UP = "catch_up";
    public static final String REASON_OVERLAP = "overlap";
    public static final String REASON_COUNT_LIMIT = "count_limit";
    public static final String REASON_SESSION_NOT_ACTIVE = "session_not_active";
    public static final String REASON_REVISION_STALE = "revision_stale";
    public static final String REASON_DEFINITION_RETIRED = "definition_retired";
    public static final String REASON_ANSWER_UNOBTAINABLE = "answer_unobtainable";
    /** The gate probe withheld the fire (docs/design/2026-10-22-managed-automation-gate.md). */
    public static final String REASON_GATE_QUIET = "gate_quiet";
    public static final String REASON_GATE_FAILED = "gate_failed";
    public static final String REASON_GATE_BLOCKED = "gate_blocked";
    public static final String REASON_GATE_UNKNOWN = "gate_unknown";
    /** The fire route's refusal codes a retry can never change (R3-11). */
    private static final Set<String> DEFINITIVE_REFUSALS = Set.of(
            "invalid_automation_operation", "automation_mode_disabled",
            "automation_count_limit", "automation_operation_conflict");

    private final AutomationLedgerStore store;
    private final HarnessConnector harness;
    private final ManagedAgentSettings.Automation settings;
    private final Supplier<Long> clock;
    private final String owner;
    private final Executor executor;
    private final Executor delivery;
    private final Set<String> inFlight = ConcurrentHashMap.newKeySet();
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;

    @Autowired(required = false)
    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    @Autowired
    public AutomationScanner(AutomationLedgerStore store,
            HarnessConnector harness, ManagedAgentSettings properties,
            @Qualifier("automationScannerExecutor")
                    ThreadPoolTaskExecutor pool,
            @Qualifier("automationDeliveryExecutor")
                    ThreadPoolTaskExecutor deliveries) {
        this(store, harness, properties.getAutomation(),
                System::currentTimeMillis, "automation-" + UUID.randomUUID(),
                pool.getThreadPoolExecutor(), deliveries.getThreadPoolExecutor());
    }

    AutomationScanner(AutomationLedgerStore store, HarnessConnector harness,
            ManagedAgentSettings.Automation settings,
            Supplier<Long> clock, String owner) {
        this(store, harness, settings, clock, owner, Runnable::run);
    }

    AutomationScanner(AutomationLedgerStore store, HarnessConnector harness,
            ManagedAgentSettings.Automation settings,
            Supplier<Long> clock, String owner, Executor executor) {
        this(store, harness, settings, clock, owner, executor, Runnable::run);
    }

    AutomationScanner(AutomationLedgerStore store, HarnessConnector harness,
            ManagedAgentSettings.Automation settings, Supplier<Long> clock,
            String owner, Executor executor, Executor delivery) {
        this.delivery = delivery;
        this.store = store;
        this.harness = harness;
        this.settings = settings;
        this.clock = clock;
        this.owner = owner;
        this.executor = executor;
    }

    @Scheduled(scheduler = "managedAutomationScheduler", fixedDelayString =
            "${qwen.managed-agent.automation.scan-delay:10s}")
    public void scan() {
        if (!settings.isEnabled()) {
            return;
        }
        try {
            long now = clock.get();
            if (!settings.isShardingEnabled()) {
                submit(now, AutomationShards.ALL);
                return;
            }
            AutomationShards shards = store.schedulerShards(owner);
            if (!shards.isEmpty()) {
                submit(now, shards);
            }
            // A failing discovery must not keep healthy peers off these shards.
            store.renewScheduler(owner, settings.getLease().toMillis());
        } catch (RuntimeException error) {
            LOG.warn("automation scan failed failure={}", error.getMessage(),
                    error);
        }
    }

    private boolean initializeFirst;
    // The due key is globally ordered. Resetting it on membership churn
    // would replay a rejected first page forever; wrap within the new set.
    private AutomationLedgerStore.DueCursor afterDue;

    private void submit(long now, AutomationShards shards) {
        long capacity = (long) settings.getScannerThreads() + settings.getScannerQueueCapacity();
        var backlog = store.deliveryBacklog(now, capacity, shards);
        long remaining = Math.max(0, 2 * capacity - backlog.readyPressure());
        var counts = backlog.byTenant();
        Set<String> saturated = new HashSet<>();
        counts.forEach((tenant, count) -> {
            if (count >= 2 * capacity) {
                saturated.add(tenant);
            }
        });
        initializeFirst = !initializeFirst;
        long oldestAge = backlog.pending() == 0 ? 0 : Math.max(0, now - backlog.oldestCreatedAt());
        LOG.debug("automation backlog pending={} oldestAgeMs={} remaining={}",
                backlog.pending(), oldestAge, remaining);
        Set<String> submitted = new HashSet<>();
        var retries = store.findFiringSchedules(now, SCAN_LIMIT, shards);
        for (ScheduleRow row : retries) {
            submitted.add(row.tenantId() + '\0' + row.scheduleId());
        }
        int limit = (int) Math.min(SCAN_LIMIT, remaining);
        List<ScheduleRow> rows = limit == 0 ? List.of() : store.findArmed(now, limit,
                submitted, saturated, initializeFirst, afterDue, shards);
        long recoveryBudget = rows.isEmpty() ? SCAN_LIMIT : (capacity + 1) / 2;
        for (ScheduleRow row : retries) {
            int accepted = submitRow(row, now, false);
            if (accepted < 0 || (accepted > 0 && --recoveryBudget == 0)) {
                break;
            }
        }
        for (int page = 1; !rows.isEmpty(); page++) {
            for (ScheduleRow row : rows) {
                submitted.add(row.tenantId() + '\0' + row.scheduleId());
                if (saturated.contains(row.tenantId())) {
                    continue;
                }
                int accepted = submitRow(row, now, true);
                // A rejected multi-slot handoff leaves its due time unchanged.
                if (accepted >= 0 && row.nextFireAt() != null) {
                    afterDue = new AutomationLedgerStore.DueCursor(row.nextFireAt(),
                            row.scheduleId(), row.tenantId());
                }
                if (accepted > 0 && counts.merge(row.tenantId(), 1L, Long::sum) >= 2 * capacity) {
                    saturated.add(row.tenantId());
                }
                if (accepted < 0 || (accepted > 0 && --remaining == 0)) {
                    return;
                }
            }
            if (rows.size() < limit) {
                afterDue = null;
                return;
            }
            if (page >= settings.getScannerPagesPerScan()) {
                return;
            }
            limit = (int) Math.min(SCAN_LIMIT, remaining);
            rows = store.findArmed(now, limit, submitted, saturated, initializeFirst, afterDue, shards);
        }
    }

    /** 1 = queued, 0 = already in flight, -1 = queue rejected. */
    private int submitRow(ScheduleRow row, long now, boolean prepare) {
        String key = row.tenantId() + '\0' + row.scheduleId();
        if (!inFlight.add(key)) {
            return 0;
        }
        try {
            Executor pool = prepare ? executor : delivery;
            pool.execute(() -> runRow(row, now, key, prepare, prepare));
            return 1;
        } catch (RejectedExecutionException error) {
            inFlight.remove(key);
            LOG.warn("automation row backpressured tenant={} schedule={} reason=queue_full",
                    row.tenantId(), row.scheduleId());
            return -1;
        }
    }

    private void runRow(ScheduleRow row, long now, String key, boolean prepare,
            boolean deriveSlots) {
        boolean handedOff = false;
        try {
            if (claimed(row, now, deriveSlots, prepare) == NEEDS_DELIVERY) {
                delivery.execute(() -> runRow(row, now, key, false, true));
                handedOff = true;
            }
        } catch (RejectedExecutionException error) {
            LOG.warn("automation delivery backpressured tenant={} schedule={}",
                    row.tenantId(), row.scheduleId());
        } catch (RuntimeException error) {
            LOG.warn("automation row failed tenant={} schedule={} failure={}",
                    row.tenantId(), row.scheduleId(), error.getMessage(), error);
        } finally {
            if (!handedOff) {
                inFlight.remove(key);
            }
        }
    }

    /** One tick at {@code now}; answers how many occurrences fired. */
    public int tick(long now) {
        // Rows go to a bounded pool, one task per candidate: a gated fire
        // can hold the Harness relay for tens of seconds and a serial tick
        // made one slow definition delay every definition on the node
        // (#15418). Work stays per-row: a row's claim — and the lease it
        // takes from the claim time — happens inside its own task, so a
        // queued task never holds an expiring lease, and two tasks racing
        // one row meet the same atomic claim guard two nodes do. The tick
        // joins before returning. Scheduled scans use submit() instead.
        Map<FutureTask<Integer>, ScheduleRow> pending = new LinkedHashMap<>();
        Set<String> submitted = new HashSet<>();
        for (ScheduleRow row : store.findArmed(SCAN_LIMIT)) {
            pending.put(new FutureTask<>(() -> claimed(row, now, true)), row);
            // The same NUL separator the store's composite keys use: no
            // tenant or schedule id character set has to keep this safe.
            submitted.add(row.tenantId() + '\0' + row.scheduleId());
        }
        // Claims whose answer was lost belong to live definitions whether
        // or not they are still armed: a disabled definition's manual run
        // is re-driven here. An armed row holding one fires its re-drive in
        // the same task, so it appears in this loop once.
        for (ScheduleRow row : store.findFiringSchedules(now, SCAN_LIMIT)) {
            if (submitted.add(row.tenantId() + '\0' + row.scheduleId())) {
                pending.put(new FutureTask<>(() -> claimed(row, now, false)), row);
            }
        }
        int accepted = 0;
        RejectedExecutionException rejection = null;
        for (FutureTask<Integer> task : pending.keySet()) {
            try {
                executor.execute(task);
                accepted++;
            } catch (RejectedExecutionException rejected) {
                rejection = rejected;
                break;
            }
        }
        int fired = 0;
        Throwable failure = null;
        int additionalFailures = 0;
        List<String> failureSample = new ArrayList<>();
        for (Map.Entry<FutureTask<Integer>, ScheduleRow> task : pending.entrySet()) {
            // A synchronous caller can finish the overflow after joining the pool.
            if (accepted-- <= 0) {
                if (executor instanceof ExecutorService pool && pool.isShutdown()) {
                    if (failure == null) {
                        failure = rejection;
                    }
                    break;
                }
                task.getKey().run();
            }
            try {
                fired += task.getKey().get();
            } catch (InterruptedException error) {
                // Context close interrupted the join: any acquired claims
                // remain durable. Stop joining instead of parking the
                // shutdown behind the relay's timeouts.
                Thread.currentThread().interrupt();
                if (failure == null) {
                    failure = error;
                }
                break;
            } catch (ExecutionException error) {
                // Join every task before reporting one failure: the rows
                // are independent, and a tick must never return with work
                // still owed to the caller's lease accounting.
                if (failure == null) {
                    failure = error.getCause();
                } else {
                    additionalFailures++;
                }
                if (failureSample.size() < 3) {
                    ScheduleRow row = task.getValue();
                    // The sample is the only record of an additional
                    // failure, so a message-less one must still name
                    // itself instead of rendering "failure=null".
                    Throwable cause = error.getCause();
                    String detail = cause.getMessage() != null
                            ? cause.getMessage()
                            : cause.getClass().getName();
                    failureSample.add("tenant=" + row.tenantId()
                            + " schedule=" + row.scheduleId()
                            + " failure=" + detail);
                }
            }
        }
        if (additionalFailures > 0) {
            LOG.warn("automation scan had additionalObservedTaskFailures={}"
                    + " submitted={} sample={} (an interrupted join stops early;"
                    + " the count excludes the rethrown first failure,"
                    + " the sample includes it)",
                    additionalFailures, pending.size(), failureSample);
        }
        if (failure instanceof Error error) {
            throw error;
        }
        if (failure instanceof RuntimeException error) {
            throw error;
        }
        if (failure != null) {
            throw new IllegalStateException(failure);
        }
        return fired;
    }

    private static final int NEEDS_DELIVERY = -1;

    private int claimed(ScheduleRow row, long now, boolean deriveSlots) {
        return claimed(row, now, deriveSlots, false);
    }

    private int claimed(ScheduleRow row, long now, boolean deriveSlots, boolean prepare) {
        // The lease runs from the claim itself, not from the tick's start:
        // a long tick — up to the pool's depth times the fire's hold —
        // must never hand out an already-expired lease another node can
        // take the moment it is written.
        long claimedAt = clock.get();
        long fence = store.claim(row.tenantId(), row.scheduleId(), owner,
                settings.getLease().toMillis(), claimedAt);
        if (fence < 0) {
            return 0;
        }
        try {
            // The row as it stands under the lease, not the pre-claim
            // snapshot: a definition disabled or retired meanwhile derives
            // no slots.
            ScheduleRow fresh = store.findSchedule(row.tenantId(),
                    row.scheduleId()).orElse(row);
            if (prepare && !store.findFiring(fresh.tenantId(), fresh.scheduleId(), now).isEmpty()) {
                return NEEDS_DELIVERY;
            }
            int fired = prepare ? 0 : redrive(fresh, fence, now);
            if (deriveSlots && fresh.enabled() && fresh.blockedReason() == null
                    && (fresh.nextFireAt() == null || fresh.nextFireAt() <= now)
                    && AutomationLedgerStore.STATE_LIVE.equals(fresh.state())) {
                fired += work(fresh, fence, now, prepare);
            }
            return fired;
        } catch (RuntimeException error) {
            LOG.warn("automation scan of definition failed tenant={}"
                    + " schedule={} failure={}", row.tenantId(),
                    row.scheduleId(), error.getMessage(), error);
            return 0;
        } finally {
            store.release(row.tenantId(), row.scheduleId(), owner, fence,
                    clock.get());
        }
    }

    /** Claims whose answer was lost: the same operation, re-driven, each
     * on its own so one refusing row never blocks the others or the slots. */
    private int redrive(ScheduleRow row, long fence, long now) {
        int fired = 0;
        for (OccurrenceRow firing : store.findFiring(row.tenantId(),
                row.scheduleId(), now)) {
            try {
                LOG.debug("automation delivery attempt ageMs={} attempts={}",
                        Math.max(0, clock.get() - firing.createdAt()), firing.attempts());
                if (fireSpan(row, firing.occurrenceKey(), firing.trigger()).root()
                        .link(firing.traceContext())
                        .call(span -> fire(row, firing, owner, fence, clock.get()))) {
                    fired++;
                }
            } catch (RuntimeException error) {
                defer(row, firing, owner, fence, error, clock.get());
            }
        }
        return fired;
    }

    private int work(ScheduleRow row, long fence, long now, boolean prepare) {
        ZoneId zone = CronSlots.resolve(row.timezone()).orElse(null);
        CronSlots.Matcher matcher;
        try {
            matcher = zone == null ? null : CronSlots.compile(row.cron());
        } catch (IllegalArgumentException error) {
            matcher = null;
        }
        if (zone == null || matcher == null) {
            store.block(row.tenantId(), row.scheduleId(), owner, fence, row.definitionRevision(),
                    zone == null ? "timezone " + row.timezone()
                            + " does not resolve on this host"
                            : "cron " + row.cron() + " does not compile",
                    now);
            return 0;
        }
        long from = Math.max(row.armedAt(), now - settings.getLookback()
                .toMillis());
        if (row.watermarkSlot() != null) {
            from = Math.max(from, row.watermarkSlot());
        }
        CronSlots.Slots window = CronSlots.between(matcher, zone, from, now,
                settings.getMaxSlotsPerTick());
        // Later admissions can depend on the preceding Harness answer.
        if (prepare && window.slots().size() > 1) {
            return NEEDS_DELIVERY;
        }
        if (window.truncated()) {
            LOG.warn("automation window cut at its oldest end tenant={}"
                    + " schedule={} kept={}", row.tenantId(), row.scheduleId(),
                    window.slots().size());
        }
        int fired = 0;
        Set<Long> catchUp = catchUpSlots(row, window.slots(), now);
        for (long slot : window.slots()) {
            boolean timely = now - slot <= settings.getLateTolerance()
                    .toMillis();
            if (timely || catchUp.contains(slot)) {
                String trigger = timely ? TRIGGER_SCHEDULED : TRIGGER_CATCH_UP;
                if (prepare) {
                    if (admissionRefusal(row) != null) {
                        return NEEDS_DELIVERY;
                    }
                    String key = CronSlots.occurrenceKey(slot);
                    var decision = fireSpan(row, key, trigger).root().call(span ->
                            record(row, fence, key, slot, trigger,
                                    AutomationLedgerStore.OUTCOME_FIRING, null, now));
                    if (decision.isEmpty()) {
                        return 0;
                    }
                    if (AutomationLedgerStore.OUTCOME_FIRING.equals(decision.get().outcome())) {
                        fired = NEEDS_DELIVERY;
                    }
                } else if (decide(row, fence, slot, trigger, now)) {
                    fired++;
                }
            } else if (record(row, fence, CronSlots.occurrenceKey(slot), slot,
                    TRIGGER_SCHEDULED, AutomationLedgerStore.OUTCOME_MISSED,
                    null, now).isEmpty()) {
                return fired;
            }
        }
        // Every minute up to now is covered: the next tick starts here, and
        // a later revision never re-arms a covered slot.
        long covered = Math.floorDiv(now, 60_000L) * 60_000L;
        var next = CronSlots.nextSlotAfter(matcher, zone, covered);
        if (next.isEmpty()) {
            store.block(row.tenantId(), row.scheduleId(), owner, fence, row.definitionRevision(),
                    "cron has no matching date in a Gregorian calendar cycle", now);
            return fired;
        }
        store.advanceWatermark(row.tenantId(), row.scheduleId(), owner, fence,
                row.definitionRevision(), covered, next.getAsLong(), now);
        return fired;
    }

    /** The late slots the catch-up policy fires: none, the newest, or N. */
    private Set<Long> catchUpSlots(ScheduleRow row, List<Long> slots,
            long now) {
        List<Long> late = new ArrayList<>();
        for (long slot : slots) {
            if (now - slot > settings.getLateTolerance().toMillis()) {
                late.add(slot);
            }
        }
        Set<Long> chosen = new HashSet<>();
        int keep = switch (row.catchUp()) {
            case "latest" -> 1;
            case "bounded" -> row.catchUpLimit() == null ? 0
                    : (int) Math.min(row.catchUpLimit(), late.size());
            default -> 0;
        };
        for (int index = Math.max(0, late.size() - keep); index < late.size();
                index++) {
            chosen.add(late.get(index));
        }
        return chosen;
    }

    /**
     * One due slot: an existing decision stands; a target that is not
     * active skips; the overlap policy admits against the active count; an
     * admitted occurrence is recorded firing before the Harness is asked.
     */
    private boolean decide(ScheduleRow row, long fence, long slot,
            String trigger, long now) {
        String key = CronSlots.occurrenceKey(slot);
        if (store.findOccurrence(row.tenantId(), row.scheduleId(), key)
                .isPresent()) {
            return false;
        }
        String refusal = admissionRefusal(row);
        if ((REASON_OVERLAP.equals(refusal) || REASON_COUNT_LIMIT
                .equals(refusal)) && !store.hasOpenTurn(row.tenantId(),
                row.sessionId())) {
            // A run stuck with its Harness dead holds this refusal — and
            // its wake turn's parked lease on the Workspace — for as long
            // as no fire or Turn loads the Session: under overlap `skip`
            // nothing ever will. Ask the Harness to reconcile the blocking
            // runs first: a live one answers unchanged and the refusal
            // stands; a crashed one settles and frees the slot chain and
            // the lease; a definition the Harness reports retired refresh-
            // retires here instead of standing forever.
            ReconcileOutcome outcome = reconcileBlockingRuns(row);
            if (outcome.definitionEnded()) {
                record(row, fence, key, slot, trigger,
                        AutomationLedgerStore.OUTCOME_SKIPPED,
                        REASON_DEFINITION_RETIRED, now);
                return false;
            }
            if (!outcome.resolved().isEmpty()) {
                // The mirror's correction rides the event stream the
                // commit that answered just applied (the host store's
                // commit applies the record synchronously); a mirror that
                // lags is the unit-fake's shape. Price off the recounted
                // active, subtracting only what STILL appears blocking:
                // resolving what the answer proved terminal while the
                // mirror already drops it must not subtract twice.
                int fanOut = Math.max(2, settings.getConcurrency() + 1);
                int after = store.countActive(row.tenantId(),
                        row.scheduleId());
                int lagging = 0;
                Set<String> still = new HashSet<>();
                for (OccurrenceView blocking : store.findBlockingRuns(
                        row.tenantId(), row.scheduleId(), fanOut)) {
                    still.add(blocking.occurrence().occurrenceKey());
                }
                for (String asked : outcome.resolved()) {
                    if (still.contains(asked)) {
                        lagging++;
                    }
                }
                refusal = countRefusal(row, after - lagging);
            }
        }
        if (refusal != null) {
            record(row, fence, key, slot, trigger,
                    AutomationLedgerStore.OUTCOME_SKIPPED, refusal, now);
            return false;
        }
        // Recorded inside the span, so a re-drive links to this first fire.
        return fireSpan(row, key, trigger).root().call(span -> {
            Optional<OccurrenceRow> occurrence = record(row, fence, key, slot,
                    trigger, AutomationLedgerStore.OUTCOME_FIRING, null, now);
            if (occurrence.isEmpty() || !AutomationLedgerStore.OUTCOME_FIRING
                    .equals(occurrence.get().outcome())) {
                return false;
            }
            try {
                return fire(row, occurrence.get(), owner, fence, clock.get());
            } catch (RuntimeException error) {
                span.recordSafeError(error);
                defer(row, occurrence.get(), owner, fence, error, clock.get());
                return false;
            }
        });
    }

    ManagedTracer.SpanBuilder fireSpan(ScheduleRow row, String occurrenceKey,
            String trigger) {
        // A manual key holds the caller's Idempotency-Key: name the run instead.
        return tracer.spanBuilder("managed_agent.automation.fire")
                .attribute("managed_agent.tenant_id", row.tenantId())
                .attribute("session.id", row.sessionId())
                .attribute("managed_agent.schedule_id", row.scheduleId())
                .attribute("managed_agent.run_id", AutomationLedgerStore
                        .automationRunId(row.scheduleId(), occurrenceKey))
                .attribute("managed_agent.trigger", trigger);
    }

    /**
     * What one decision learned by reconciling: the occurrence keys whose
     * runs the pass provably unblocked, and whether the definition — or its
     * Session, as the Store confirms — is gone for good.
     */
    private record ReconcileOutcome(Set<String> resolved,
            boolean definitionEnded) {
    }

    /**
     * The blocking occurrences of a count-based refusal, reconciled with
     * the Harness: for each it loads its Session — the wake pump's crash
     * classification and aftermath run there — and answers whether the
     * crashed wake turn's run settled, its park cleared and its lease
     * came back. A live run reports untouched; an unanswered reconcile
     * keeps the refusal and the next due slot retries; a retired
     * definition or Session ends here, the way a fired answer's refusal
     * refresh-terminates its mirror.
     */
    private ReconcileOutcome reconcileBlockingRuns(ScheduleRow row) {
        Set<String> resolved = new HashSet<>();
        for (OccurrenceView blocking : store.findBlockingRuns(row.tenantId(),
                row.scheduleId(),
                Math.max(2, settings.getConcurrency() + 1))) {
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("operationId", UUID.randomUUID().toString());
            body.put("kind", "reconcile_run");
            body.put("scheduleId", row.scheduleId());
            body.put("occurrenceKey", blocking.occurrence().occurrenceKey());
            try {
                Map<String, Object> answer = harness.runAutomationOperation(
                        row.tenantId(), row.sessionId(), body);
                Object run = answer.get("run");
                // Resolution keys on what the ASKED occurrence's run
                // proves, never on the route's repaired flag: the route
                // may have settled a different, older pending input
                // while this run is still live, and the journal
                // vocabulary's `settled` is the mirror's `completed`.
                String state = run instanceof Map<?, ?> summary
                        ? String.valueOf(summary.get("state"))
                        : null;
                if ("settled".equals(state) || "completed".equals(state)
                        || "failed".equals(state) || "cancelled".equals(state)) {
                    resolved.add(blocking.occurrence().occurrenceKey());
                }
            } catch (HarnessHttpFailure error) {
                String code = errorCode(error);
                if ("automation_retired".equals(code)
                        || "automation_not_found".equals(code)
                        || sessionEnded(row, code)) {
                    // The chain — or its Session — is gone for good:
                    // refresh the mirror like a fired answer does instead
                    // of recording skipped-overlap for every future slot.
                    store.retire(row.tenantId(), row.scheduleId(),
                            clock.get());
                    return new ReconcileOutcome(resolved, true);
                }
                // An unanswered reconcile tries nothing further this
                // decision: the refusal it stood behind is the accurate
                // record, and the next due slot re-drives the repair.
                LOG.warn("automation reconcile failed tenant={} schedule={}"
                        + " occurrence={} failure={}", row.tenantId(),
                        row.scheduleId(), blocking.occurrence()
                                .occurrenceKey(), error.getMessage());
            } catch (RuntimeException error) {
                LOG.warn("automation reconcile failed tenant={} schedule={}"
                        + " occurrence={} failure={}", row.tenantId(),
                        row.scheduleId(), blocking.occurrence()
                                .occurrenceKey(), error.getMessage());
            }
        }
        return new ReconcileOutcome(resolved, false);
    }

    /** Why a due occurrence may not fire now, or null when it may. */
    public String admissionRefusal(ScheduleRow row) {
        if (!"ACTIVE".equals(store.sessionStatus(row.tenantId(),
                row.sessionId()))) {
            return REASON_SESSION_NOT_ACTIVE;
        }
        // A public Turn waiting on the Session is retried by the dispatcher
        // with backoff, while the wake pump starts a queued automation input
        // the moment the Session idles: under any overlap policy a new fire
        // would overtake the Turn, and a recurring definition could starve
        // it indefinitely. The waiting Turn goes first.
        if (store.hasOpenTurn(row.tenantId(), row.sessionId())) {
            return REASON_OVERLAP;
        }
        return countRefusal(row,
                store.countActive(row.tenantId(), row.scheduleId()));
    }

    /**
     * Whether a {@code hosted_session_not_found} refusal means the Session
     * ended. It proves only that the answering Harness does not hold the
     * Session — a pool member that drained and released it answers the same
     * (#15795) — so the Store decides. A Session that left ACTIVE never
     * returns to it, and admission skips every slot it would fire, so its
     * definitions end with it. One still ACTIVE takes a transient refusal's
     * path — the fire's bounded backoff, the reconcile's standing refusal —
     * and its mirror stays live.
     */
    private boolean sessionEnded(ScheduleRow row, String code) {
        return "hosted_session_not_found".equals(code)
                && !"ACTIVE".equals(store.sessionStatus(row.tenantId(),
                        row.sessionId()));
    }

    /** The count-based arm of the admission, priced against {@code active}. */
    private String countRefusal(ScheduleRow row, int active) {
        return switch (row.overlap()) {
            case "queue_one" -> active < 2 ? null : REASON_OVERLAP;
            case "allow" -> active < settings.getConcurrency() ? null
                    : REASON_COUNT_LIMIT;
            default -> active < 1 ? null : REASON_OVERLAP;
        };
    }

    private Optional<OccurrenceRow> record(ScheduleRow row, long fence,
            String key, Long slot, String trigger, String outcome,
            String reason, long now) {
        return store.recordOccurrence(OccurrenceRow.decision(row, key, slot,
                trigger, outcome, reason, fence, now), owner);
    }

    /**
     * Fires one firing occurrence through the Harness and settles its row
     * under the caller's lease ({@code owner}, {@code fence}): fired on an
     * answer; a definition that moved under it is re-read once and the row
     * re-pinned to the live revision before a second try, else skipped; a
     * definition that ended skips and retires the mirror. Anything else
     * propagates to the caller's backoff.
     */
    public boolean fire(ScheduleRow row, OccurrenceRow occurrence,
            String owner, long fence, long now) {
        return fire(row, occurrence, owner, fence, now, true);
    }

    private boolean fire(ScheduleRow row, OccurrenceRow occurrence,
            String owner, long fence, long now, boolean mayRepin) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("operationId", UUID.randomUUID().toString());
        body.put("kind", "fire_run");
        body.put("scheduleId", row.scheduleId());
        body.put("definitionRevision", occurrence.definitionRevision());
        body.put("occurrenceKey", occurrence.occurrenceKey());
        body.put("trigger", occurrence.trigger());
        body.put("firedAt", now);
        Map<String, Object> answer;
        try {
            answer = harness.runAutomationOperation(row.tenantId(),
                    row.sessionId(), body);
        } catch (HarnessHttpFailure error) {
            String code = errorCode(error);
            if ("automation_revision_stale".equals(code)) {
                // A definition changed after this scanner read it: reload
                // the committed projection and re-pin the claim once.
                Optional<ScheduleRow> moved = Optional.empty();
                if (mayRepin) {
                    moved = store.findSchedule(row.tenantId(),
                            row.scheduleId());
                }
                if (moved.isPresent()
                        && AutomationLedgerStore.STATE_LIVE.equals(
                                moved.get().state())
                        && (TRIGGER_MANUAL.equals(occurrence.trigger())
                                || (occurrence.slot() != null && occurrence.slot() > moved.get().armedAt()))
                        && moved.get().definitionRevision()
                                != occurrence.definitionRevision()
                        && store.repinOccurrence(row.tenantId(),
                                row.scheduleId(), occurrence.occurrenceKey(),
                                moved.get().definitionRevision(), owner,
                                fence, now)) {
                    return fire(moved.get(), store.findOccurrence(
                            row.tenantId(), row.scheduleId(),
                            occurrence.occurrenceKey()).orElse(occurrence),
                            owner, fence, now, false);
                }
                store.settleOccurrence(row.tenantId(), row.scheduleId(),
                        occurrence.occurrenceKey(),
                        AutomationLedgerStore.OUTCOME_SKIPPED,
                        REASON_REVISION_STALE, owner, fence, now);
                return false;
            }
            if ("automation_retired".equals(code)
                    || "automation_not_found".equals(code)
                    || sessionEnded(row, code)) {
                store.settleOccurrence(row.tenantId(), row.scheduleId(),
                        occurrence.occurrenceKey(),
                        AutomationLedgerStore.OUTCOME_SKIPPED,
                        REASON_DEFINITION_RETIRED, owner, fence, now);
                store.retire(row.tenantId(), row.scheduleId(), now);
                return false;
            }
            if (error.getStatusCode() >= 400 && error.getStatusCode() < 500
                    && DEFINITIVE_REFUSALS.contains(code)) {
                // Only the route's definitive automation refusals settle a
                // slot forever: every other 4xx — a transient session-state
                // one like hosted_session_blocked most of all — defers and
                // re-drives under the bounded backoff, visible at
                // MAX_FIRE_ATTEMPTS rather than skipped forever.
                store.settleOccurrence(row.tenantId(), row.scheduleId(),
                        occurrence.occurrenceKey(),
                        AutomationLedgerStore.OUTCOME_SKIPPED, code, owner,
                        fence, now);
                return false;
            }
            throw error;
        }
        // A gated definition answers how its probe decided: only a delivery
        // claimed a run; every other outcome settles the slot skipped under
        // its own reason, with the detail. The definition's gate status
        // moves once the occurrence is settled, so a settle that fails and is
        // re-driven does not count its replayed answer twice.
        if (answer != null && answer.get("gate") instanceof Map<?, ?> gate) {
            String outcome = String.valueOf(gate.get("outcome"));
            String detail = gate.get("detail") instanceof String text
                    ? text : null;
            if (!AutomationLedgerStore.GATE_DELIVERED.equals(outcome)) {
                String reason = switch (outcome) {
                    case AutomationLedgerStore.GATE_QUIET -> REASON_GATE_QUIET;
                    case AutomationLedgerStore.GATE_UNKNOWN ->
                        REASON_GATE_UNKNOWN;
                    case AutomationLedgerStore.GATE_BLOCKED ->
                        REASON_GATE_BLOCKED;
                    default -> REASON_GATE_FAILED;
                };
                if (store.settleOccurrence(row.tenantId(), row.scheduleId(),
                        occurrence.occurrenceKey(),
                        AutomationLedgerStore.OUTCOME_SKIPPED, reason, detail,
                        owner, fence, now)) {
                    store.recordGateOutcome(row,
                            occurrence.definitionRevision(), owner, fence,
                            outcome, detail, now);
                }
                return false;
            }
            boolean fired = store.settleOccurrence(row.tenantId(),
                    row.scheduleId(), occurrence.occurrenceKey(),
                    AutomationLedgerStore.OUTCOME_FIRED, null, owner, fence, now);
            if (fired) {
                store.recordGateOutcome(row, occurrence.definitionRevision(),
                        owner, fence, outcome, detail, now);
            }
            return fired;
        }
        return store.settleOccurrence(row.tenantId(), row.scheduleId(),
                occurrence.occurrenceKey(), AutomationLedgerStore.OUTCOME_FIRED,
                null, owner, fence, now);
    }

    /**
     * A fire whose answer could not be obtained: the claim stays firing
     * and is re-driven with backoff; past the bound it is recorded unknown
     * — visible, never re-driven, never counted as a run that ended.
     */
    void defer(ScheduleRow row, OccurrenceRow occurrence, String owner,
            long fence, RuntimeException error, long now) {
        int attempts = occurrence.attempts() + 1;
        if (attempts >= MAX_FIRE_ATTEMPTS) {
            store.settleOccurrence(row.tenantId(), row.scheduleId(),
                    occurrence.occurrenceKey(),
                    AutomationLedgerStore.OUTCOME_UNKNOWN,
                    REASON_ANSWER_UNOBTAINABLE, owner, fence, now);
            LOG.warn("automation claim gives up tenant={} schedule={}"
                    + " occurrence={} after={} failure={}", row.tenantId(),
                    row.scheduleId(), occurrence.occurrenceKey(), attempts,
                    error.getMessage());
            return;
        }
        long delay = Math.min(300_000L, 1_000L * (1L << Math.min(attempts, 8)));
        store.deferOccurrence(row.tenantId(), row.scheduleId(),
                occurrence.occurrenceKey(), attempts, now + delay,
                error.getMessage(), owner, fence, now);
        LOG.warn("automation fire deferred tenant={} schedule={} occurrence={}"
                + " attempt={} failure={}", row.tenantId(), row.scheduleId(),
                occurrence.occurrenceKey(), attempts, error.getMessage());
    }

    static String errorCode(HarnessHttpFailure error) {
        String code = error.getErrorCode();
        return code != null ? code
                : HarnessConflictCodes.bodyCode(error.getResponseBody());
    }
}
