package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Pending;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Row;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.TargetTurn;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * Carries a delegation from its dispatch to its result (#22906): finishes a
 * dispatch whose answer was lost, watches the target Turn, and copies its
 * result into the delegating Session. It never closes the target Session. See
 * docs/design/2026-12-29-managed-cross-workspace-delegation.md, sections 4.7
 * and 4.8.
 */
@Service
public class SessionDelegationRelay {
    private static final Logger LOG = LoggerFactory.getLogger(SessionDelegationRelay.class);
    static final int SCAN_LIMIT = 50;
    private static final int MAX_RESULT_BYTES = ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES;
    /** Bounded retries before the outcome of an ended target Turn is recorded as unknown. */
    private static final int MAX_ATTEMPTS = 64;
    private static final long LEASE_MS = 30_000;
    /** The gap between two looks at a Turn that still runs, or at a Session that is still busy. */
    private static final long HEARTBEAT_MS = 5_000;
    /** How long the Harness that asked keeps the dispatch to itself. */
    static final long REDISPATCH_AFTER_MS = 15_000;
    static final long GIVE_UP_AFTER_MS = 600_000;
    private static final String NO_TEXT = "The delegated Session finished its Turn without a text reply.";

    private final SessionDelegationStore delegations;
    private final SessionDelegationService dispatches;
    private final ChildResultRelayStore records;
    private final ManagedAgentService sessions;
    private final ManagedWorkspaceRegistry workspaces;
    private final HarnessConnector harness;
    private final ManagedAgentSettings settings;
    private final ObjectMapper mapper;
    private final ThreadPoolExecutor executor;
    private final String worker = "delegation-relay-" + UUID.randomUUID();
    private final LeaseRenewalRunner runner = new LeaseRenewalRunner(worker, "delegation-relay-renewal");
    /** The last delegation without a target that a scan took; null once a round is over. */
    private Pending lastUnstarted;
    private long nextRound = System.nanoTime();

    // Shares the child relay's threads: both load the delegating Session, and
    // that pool is sized to what one Harness process can open at once.
    @Autowired
    public SessionDelegationRelay(SessionDelegationStore delegations, SessionDelegationService dispatches,
            ChildResultRelayStore records, ManagedAgentService sessions, ManagedWorkspaceRegistry workspaces,
            HarnessConnector harness, ManagedAgentSettings settings,
            @Qualifier("managedAgentObjectMapper") ObjectMapper mapper,
            @Qualifier("childRelayExecutor") ThreadPoolTaskExecutor pool) {
        this(delegations, dispatches, records, sessions, workspaces, harness, settings, mapper,
                pool.getThreadPoolExecutor());
    }

    SessionDelegationRelay(SessionDelegationStore delegations, SessionDelegationService dispatches,
            ChildResultRelayStore records, ManagedAgentService sessions, ManagedWorkspaceRegistry workspaces,
            HarnessConnector harness, ManagedAgentSettings settings, ObjectMapper mapper,
            ThreadPoolExecutor executor) {
        this.delegations = delegations;
        this.dispatches = dispatches;
        this.records = records;
        this.sessions = sessions;
        this.workspaces = workspaces;
        this.harness = harness;
        this.settings = settings;
        this.mapper = mapper;
        this.executor = executor;
    }

    @PreDestroy
    void stopRenewals() {
        runner.close();
    }

    // The delegation setting does not stop this scan: turning it off refuses
    // new delegations, and the open ones still finish.
    @Scheduled(scheduler = "childRelayScheduler", fixedDelayString =
            "${qwen.managed-agent.child-relay.scan-delay:2s}")
    public void scan() {
        scan(System.nanoTime());
    }

    void scan(long now) {
        if (!settings.getHarness().isEnabled() || !executor.getQueue().isEmpty()) {
            return;
        }
        List<Pending> page = new ArrayList<>(delegations.findRunning(worker, SCAN_LIMIT));
        page.addAll(nextUnstarted(now));
        Map<String, List<Pending>> bySession = new LinkedHashMap<>();
        for (Pending pending : page) {
            bySession.computeIfAbsent(pending.tenantId() + '\n' + pending.sessionId(), key -> new ArrayList<>())
                    .add(pending);
        }
        bySession.forEach((session, work) -> runner.dispatchOnce(executor, session, () -> work.forEach(this::relay)));
    }

    /**
     * The next page of the delegations without a target. One that waits for a
     * busy Session is due all the time, so each scan goes on behind the last
     * page, and a new round begins no sooner than {@link #HEARTBEAT_MS} after
     * the one before.
     */
    private List<Pending> nextUnstarted(long now) {
        if (lastUnstarted == null) {
            if (now - nextRound < 0) {
                return List.of();
            }
            nextRound = now + TimeUnit.MILLISECONDS.toNanos(HEARTBEAT_MS);
        }
        List<Pending> page = delegations.findUnstarted(worker, SCAN_LIMIT, lastUnstarted);
        lastUnstarted = page.size() < SCAN_LIMIT ? null : page.getLast();
        return page;
    }

    void relay(Pending pending) {
        try {
            if (!pending.recorded() && !answer(pending)) {
                return;
            }
            Row row = delegations.claim(pending.tenantId(), pending.sessionId(), pending.childRunId(), worker,
                    LEASE_MS);
            if (row != null) {
                work(row);
            }
        } catch (RuntimeException error) {
            LOG.warn("delegation relay failed tenant={} session={} run={}", pending.tenantId(), pending.sessionId(),
                    pending.childRunId(), error);
        }
    }

    /** Gives a delegation without a ledger row its answer once that is due. */
    private boolean answer(Pending pending) {
        boolean stopped = records.stopState(pending.tenantId(), pending.sessionId(), pending.childRunId())
                .stopRequested();
        if (!stopped && pending.ageMillis() >= GIVE_UP_AFTER_MS) {
            delegations.recordWithoutTarget(pending.tenantId(), pending.sessionId(), pending.childRunId(),
                    "delegation_not_dispatched", "The delegation could not be started in time.");
            return true;
        }
        if (!stopped && pending.ageMillis() < REDISPATCH_AFTER_MS) {
            return false;
        }
        try {
            dispatches.settle(pending.tenantId(), pending.sessionId(), pending.childRunId());
        } catch (ManagedAgentException error) {
            if (!SessionDelegationService.UNSETTLED.equals(error.getCode())) {
                throw error;
            }
            // The Session to continue is still busy: the next round asks again.
            return false;
        }
        return true;
    }

    private void work(Row row) {
        // One step can outlast the claim: loading the Session alone may take minutes.
        var renewal = runner.startFixedDelay(Duration.ofMillis(LEASE_MS), LEASE_MS / 3,
                () -> delegations.renew(row, worker, LEASE_MS),
                error -> LOG.warn("delegation relay claim renewal failed tenant={} session={} run={}",
                        row.tenantId(), row.sessionId(), row.childRunId(), error));
        try (renewal) {
            step(row);
        } catch (RuntimeException error) {
            retry(row, error);
        }
    }

    private void step(Row row) {
        String status = records.sessionStatus(row.tenantId(), row.sessionId());
        JsonNode record = records.childRunBody(row.tenantId(), row.sessionId(), row.childRunId());
        String state = record == null ? null : record.required("run").required("state").textValue();
        boolean ended = state == null || ManagedExtensionRecords.TERMINAL.contains(state);
        if (!"ACTIVE".equals(status)) {
            // The close cascade ends the record of a closing Session, so only
            // the row is left to classify here.
            if (ended && row.hasTarget()) {
                delegations.finish(row, worker, "orphaned");
            } else {
                delegations.park(row, worker, HEARTBEAT_MS);
            }
        } else if (record == null) {
            // A record that could not be read has not ended: the step is retried.
            throw new IllegalStateException("The delegation record is unreadable");
        } else if ("settled".equals(state)) {
            deliver(row, record);
        } else if (ended) {
            delegations.finish(row, worker, "done");
        } else if (!row.hasTarget()) {
            if (SessionDelegationStore.STOP_REQUESTED.equals(row.failureCode())) {
                send(row, DelegationOperations.cancelled(row));
            } else {
                fail(row, "target_refused", null);
            }
            delegations.finish(row, worker, "done");
        } else {
            DelegationOperations.attach(record, row, operation -> send(row, operation));
            watch(row, record);
        }
    }

    private void watch(Row row, JsonNode record) {
        String target = records.sessionStatus(row.tenantId(), row.targetSessionId());
        TargetTurn turn = delegations.targetTurn(row.tenantId(), row.targetSessionId(), row.targetTurnId());
        boolean stopped = record.required("stopRequested").booleanValue();
        if (turn == null || target == null || "DELETING".equals(target) || "DELETED".equals(target)) {
            fail(row, "target_failed", null);
        } else if (!turn.ended()) {
            if (stopped && !turn.cancelling()) {
                sessions.cancelChildTurn(row.tenantId(), row.sessionId(), row.targetSessionId(), row.childRunId(),
                        row.targetTurnId());
            }
            delegations.park(row, worker, HEARTBEAT_MS);
            return;
        } else if ("COMPLETED".equals(turn.status())) {
            complete(row, record, turn);
            return;
        } else if (stopped && records.turnCancelRequested(row.tenantId(), row.targetSessionId(),
                row.targetTurnId())) {
            send(row, DelegationOperations.cancelled(row));
        } else {
            fail(row, "target_failed", null);
        }
        delegations.finish(row, worker, "done");
    }

    private void complete(Row row, JsonNode record, TargetTurn turn) {
        String targetWorkspaceId = record.required("targetWorkspaceId").textValue();
        if (!mayReceive(row, targetWorkspaceId)) {
            // Says no more than for a Turn that failed: the reason is the destination's.
            fail(row, "target_failed", null);
            delegations.finish(row, worker, "done");
            return;
        }
        String text = StringUtils.defaultIfBlank(records.terminalResultText(row.tenantId(), row.targetSessionId(),
                row.targetTurnId()), NO_TEXT);
        if (text.getBytes(StandardCharsets.UTF_8).length > MAX_RESULT_BYTES) {
            fail(row, "quota_exceeded", "byte_limit");
            delegations.finish(row, worker, "done");
            return;
        }
        Map<String, Object> commit = DelegationOperations.of("commit_result", row.childRunId());
        commit.put("result", text);
        commit.put("receipt", mapper.createObjectNode()
                .put("targetWorkspaceId", targetWorkspaceId)
                .put("targetSessionId", row.targetSessionId())
                .put("targetTurnId", row.targetTurnId())
                .put("status", turn.status())
                .put("completedAt", turn.completedAt()).toString());
        send(row, commit);
        deliver(row, record);
    }

    /** Whether everyone the result reaches on behalf of the delegation can still read the destination. */
    private boolean mayReceive(Row row, String targetWorkspaceId) {
        var source = delegations.source(row.tenantId(), row.sessionId());
        return source != null && workspaces.canRead(row.tenantId(), source.ownerId(), targetWorkspaceId)
                && workspaces.canRead(row.tenantId(), row.actorId(), targetWorkspaceId);
    }

    /** The acceptance of a result the record holds; a {@code sent} delegation wakes the Session with it. */
    private void deliver(Row row, JsonNode record) {
        delegations.markDelivering(row, worker);
        Map<String, Object> accept = DelegationOperations.of("accept", row.childRunId());
        if ("sent".equals(record.required("completion").textValue())) {
            accept.put("notification", Map.of("description", "Delegated Session " + row.targetSessionId()));
        }
        send(row, accept);
        send(row, DelegationOperations.of("mark_accepted", row.childRunId()));
        delegations.finish(row, worker, "done");
    }

    private void fail(Row row, String stopReason, String reason) {
        Map<String, Object> fail = DelegationOperations.of("fail", row.childRunId());
        fail.put("stopReason", stopReason);
        fail.put("reason", reason);
        fail.put("started", row.hasTarget());
        send(row, fail);
    }

    private void send(Row row, Map<String, Object> operation) {
        harness.runChildOperation(row.tenantId(), row.sessionId(), operation);
    }

    private void retry(Row row, RuntimeException error) {
        if (error instanceof HarnessHttpFailure http && "hosted_session_open_busy".equals(http.getErrorCode())) {
            // The Harness is out of cold-open slots: a wait, not an attempt.
            delegations.park(row, worker, HEARTBEAT_MS);
            return;
        }
        LOG.warn("delegation relay step failed tenant={} session={} run={} attempts={}", row.tenantId(),
                row.sessionId(), row.childRunId(), row.attempts() + 1, error);
        if (row.hasTarget() && row.attempts() + 1 >= MAX_ATTEMPTS && targetEnded(row)) {
            try {
                fail(row, "target_failed", null);
                delegations.finish(row, worker, "unknown");
                return;
            } catch (RuntimeException refused) {
                LOG.warn("delegation relay could not give up tenant={} session={} run={}", row.tenantId(),
                        row.sessionId(), row.childRunId(), refused);
            }
        }
        delegations.defer(row, worker, Math.min(300_000L, 1_000L << Math.min(row.attempts(), 9)));
    }

    /** A target Turn that may still run keeps its row, so that its cancel is still owed. */
    private boolean targetEnded(Row row) {
        try {
            TargetTurn turn = delegations.targetTurn(row.tenantId(), row.targetSessionId(), row.targetTurnId());
            return turn == null || turn.ended();
        } catch (RuntimeException unreadable) {
            return false;
        }
    }
}
