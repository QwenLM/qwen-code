package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapabilityFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Action;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Response;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.util.concurrent.ExecutorService;

@Component
public class ActionResponseCoordinator {
    private static final Logger LOG = LoggerFactory.getLogger(ActionResponseCoordinator.class);
    private final SessionLifecycleStore sessions;
    private final ManagedActionStore actions;
    private final HarnessConnector harness;
    private final ExecutorService executor;
    private final Clock clock;
    private final ManagedAgentSettings.Dispatch dispatch;
    private final LeaseRenewalRunner runner =
            new LeaseRenewalRunner("action-response-renewal");
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;

    @Autowired(required = false)
    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    @PreDestroy
    void stopRenewals() {
        runner.close();
    }

    public ActionResponseCoordinator(
            SessionLifecycleStore sessions,
            ManagedActionStore actions,
            HarnessConnector harness,
            @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentClock") Clock clock,
            ManagedAgentSettings properties) {
        this.sessions = sessions;
        this.actions = actions;
        this.harness = harness;
        this.executor = executor;
        this.clock = clock;
        this.dispatch = properties.getDispatch();
    }

    public void dispatch(String tenant, String session, String operation) {
        if (!harness.isAvailable()) {
            LOG.debug("Action response delivery paused: Harness is disabled operation={}", operation);
            return;
        }
        runner.dispatchOnce(executor, operation, () -> deliver(tenant, session, operation));
    }

    @Scheduled(scheduler = "managedAgentScheduler", fixedDelayString = "${qwen.managed-agent.dispatch.scan-delay:1s}")
    public void recover() {
        actions.settleEndedResponses(clock.millis());
        if (!harness.isAvailable()) {
            return;
        }
        actions.deliverable(clock.millis())
                .forEach(op -> dispatch(op.tenantId(), op.sessionId(), op.operationId()));
    }

    private void deliver(String tenant, String session, String operation) {
        String owner = runner.owner();
        OperationRecord op =
                sessions.claimOperation(
                                tenant, session, operation, owner, dispatch.getLeaseDuration())
                        .orElse(null);
        if (op == null) {
            return;
        }
        long period = LeaseRenewalRunner.renewalPeriodMillis(
                dispatch.getLeaseRenewInterval(), dispatch.getLeaseDuration());
        var renewal = runner.startFixedDelay(
                dispatch.getLeaseDuration(), period,
                () -> sessions.renewLifecycleOperation(tenant, session, operation, owner,
                        op.claimGeneration(), dispatch.getLeaseDuration()),
                error -> LOG.warn("Action response lease renewal failed operation={}", operation, error));
        // The budget terminal records "the Harness never answered", so only
        // a genuinely undelivered answer may reach it. Track the answer
        // itself rather than the exception type: a 200 from resolveAction
        // means the decision IS committed (the Harness commits before it
        // answers) and a 400 is its definitive refusal, so any later failure
        // of that attempt — Java's own projection read or completion write —
        // is not a delivery failure; the attempt keeps retrying until the
        // projection heals or the Action's own end state settles it.
        try (var span = OperationTracing.startOperationExecute(tracer, op)) {
            deliverClaimed(op, owner, renewal, span);
        }
    }

    private void deliverClaimed(OperationRecord op, String owner,
            LeaseRenewalRunner.RenewalHandle renewal,
            ManagedTracer.SpanScope span) {
        String tenant = op.tenantId();
        String session = op.sessionId();
        String operation = op.operationId();
        boolean harnessAnswered = false;
        try (renewal) {
            Response response = actions.response(tenant, session, operation);
            if (settled(op, response)) {
                span.setAttribute("managed_agent.outcome", "already_settled");
                return;
            }
            if (!renewal.isLive()) {
                span.setAttribute("managed_agent.outcome", "lease_lost");
                span.setAttribute("managed_agent.error_code", "operation_lease_lost");
                span.setError("operation_lease_lost", null);
                return;
            }
            try {
                if (!resolve(op, response, renewal)) {
                    span.setAttribute("managed_agent.outcome", "already_settled");
                    return;
                }
                harnessAnswered = true;
            } catch (HarnessHttpFailure error) {
                if (settled(op, response)) {
                    span.setAttribute("managed_agent.outcome", "already_settled");
                    return;
                }
                if (error.getStatusCode() == 400) {
                    harnessAnswered = true;
                    span.setAttribute("managed_agent.outcome", "invalid_action_response");
                    span.setAttribute("managed_agent.error_code", "invalid_action_response");
                    span.setError("invalid_action_response", null);
                    actions.complete(op, owner, "invalid_action_response", null, true, clock.millis());
                    return;
                }
                throw error;
            }
            if (settled(op, response)) {
                span.setAttribute("managed_agent.outcome", "completed");
                return;
            }
            throw new DecisionNotYetProjected();
        } catch (HarnessCapabilityFailure error) {
            span.setAttribute("managed_agent.outcome", "capability_mismatch");
            span.recordSafeError(error);
            // A Harness whose capability digest no longer matches will
            // still mismatch on every future negotiation, so returning
            // this command to the outbox would retry it forever. Complete
            // it with the mismatch as the terminal answer — the same
            // terminal path the coordinator takes. Not harness_confirmed:
            // a digest mismatch is a refusal to serve, not the Harness
            // acknowledging the response.
            actions.complete(op, owner, error.getCode(), null, false,
                    clock.millis());
            LOG.warn("Action response completed terminally operation={}"
                            + " code={}",
                    operation, error.getCode());
            return;
        } catch (RuntimeException error) {
            if (harnessAnswered) {
                // Persist this attempt's answered watermark before any
                // recovery read can throw it away — a re-claimed attempt
                // must not read budgetExemptAttempt == 0 for a decision the
                // Harness already committed (review round 14, R14-3).
                sessions.markOperationAnswered(tenant, session, operation,
                        owner, op.claimGeneration());
            }
            // A lost answer may follow a committed decision. Inspect the projection
            // again before returning this command to the outbox.
            Response current = actions.response(tenant, session, operation);
            // One read of the Action serves both the settle check and the
            // expiry check below, so the verdict is taken against a single
            // row version and an answered row that keeps failing costs one
            // query per attempt rather than two (review round 2, R2-11).
            Action currentAction = action(op, current);
            if (settled(op, current, currentAction)) {
                return;
            }
            boolean projectionLag = error instanceof DecisionNotYetProjected;
            if (!projectionLag) {
                span.recordSafeError(error);
            }
            // The answer is durable, not per-attempt: an answered attempt
            // reschedules budget-exempt, and the row's watermark keeps every
            // later attempt of the same answer waiting on the projection
            // rather than the Harness — so a mid-lag failure after an
            // answered attempt never records action_response_delivery_failed
            // for a decision the Harness already committed.
            boolean answered = harnessAnswered || op.budgetExemptAttempt() > 0;
            // That exemption is bounded by the Action's own life. Once it
            // expired while still `requested`, no projection can make this
            // delivery observable any more, so the wait can no longer
            // succeed — and because Java keeps no expiry scanner of its own,
            // nothing else would ever end it: the row would outlive the
            // Action and, through the open-operation barrier, every later
            // lifecycle operation on the Session. The delivery code would be
            // false here (the Harness did answer), so an expired decision
            // records its own. It stays java_durable: with no projection
            // there is nothing the Harness confirmed that Java could certify.
            // A response that found no Harness until then ends the same way.
            if ((answered || error instanceof HarnessClaimWait) && decisionExpired(currentAction)) {
                if (projectionLag) {
                    span.recordSafeError(error);
                }
                LOG.error(
                        "Action response outlived its Action tenant={} session={}"
                                + " operation={} attempts={}",
                        tenant,
                        session,
                        operation,
                        op.attemptCount(),
                        error);
                actions.complete(
                        op,
                        owner,
                        "action_response_decision_expired",
                        null,
                        false,
                        clock.millis());
                return;
            }
            if (error instanceof RuntimeBrokerException failure
                    && !failure.isRetryable()
                    && "workspace_unavailable".equals(failure.getCode())) {
                // A named refusal keeps its own code even at budget
                // exhaustion — the generic delivery-failed code would name
                // a component that did not fail, and it is on the
                // re-admission allowlist while this one is not: recorded
                // under the generic code, a client retry would resurrect
                // the operation and burn another full budget on a refusal
                // that can never succeed.
                actions.complete(op, owner, failure.getCode(), null, false,
                        clock.millis());
                return;
            }
            if (!answered
                    && op.attemptCount() - op.budgetExemptAttempt()
                            >= dispatch.getMaxOperationRetries()) {
                LOG.error(
                        "Action response exhausted retries tenant={} session={} operation={} attempts={}",
                        tenant,
                        session,
                        operation,
                        op.attemptCount(),
                        error);
                // The Harness never answered, so the record must not claim
                // a harness_confirmed admission.
                actions.complete(
                        op,
                        owner,
                        "action_response_delivery_failed",
                        null,
                        false,
                        clock.millis());
                return;
            }
            long delay =
                    HarnessCoordinator.retryDelay(
                            dispatch.getRetryInitialDelay(),
                            dispatch.getRetryMaxDelay(),
                            op.attemptCount());
            if (answered) {
                sessions.retryOperation(
                        tenant,
                        session,
                        operation,
                        owner,
                        op.claimGeneration(),
                        Math.addExact(clock.millis(), delay),
                        true);
            } else {
                sessions.retryOperation(
                        tenant,
                        session,
                        operation,
                        owner,
                        op.claimGeneration(),
                        Math.addExact(clock.millis(), delay));
            }
            LOG.debug(
                    "Action response will retry operation={} failure={}",
                    operation,
                    error.toString());
        }
    }

    /**
     * Hands the decision to the Session's Harness; false when the Action settled first. While no poller has claimed
     * the Session it waits on within this attempt, as a Turn's dispatch does, until the Action expires: that wait
     * must not spend the retries meant for failed deliveries, and the decision leaves as soon as the claim commits.
     */
    private boolean resolve(OperationRecord op, Response response, LeaseRenewalRunner.RenewalHandle renewal) {
        while (true) {
            try {
                harness.resolveAction(op.tenantId(), op.sessionId(), response.actionId(), response.body());
                return true;
            } catch (HarnessClaimWait wait) {
                Action current = action(op, response);
                if (settled(op, response, current)) {
                    return false;
                }
                Thread thread = Thread.currentThread();
                // Only a virtual thread waits inside the call; another one would spin here.
                if (!thread.isVirtual() || thread.isInterrupted() || !renewal.isLive() || decisionExpired(current)) {
                    throw wait;
                }
            }
        }
    }

    // Admission validates expiresAt as a required number greater than
    // createdAt, so a real Action always carries a deadline. One that is
    // absent is therefore not a deadline but a row this code should not
    // judge: absent a positive expiry the wait continues rather than
    // recording a terminal invented from a missing field.
    private boolean decisionExpired(Action action) {
        long expiresAt = action.options().path("expiresAt").asLong();
        return expiresAt > 0 && clock.millis() >= expiresAt;
    }

    private Action action(OperationRecord op, Response response) {
        return actions.find(op.tenantId(), op.sessionId(), response.actionId()).orElseThrow();
    }

    private boolean settled(OperationRecord op, Response response) {
        return settled(op, response, action(op, response));
    }

    private boolean settled(OperationRecord op, Response response, Action action) {
        if ("requested".equals(action.state())) {
            return false;
        }
        boolean matched =
                "decided".equals(action.state())
                        && ManagedActionStore.decisionDigest(response.body())
                                .equals(action.decisionDigest());
        actions.complete(
                op,
                runner.owner(),
                matched ? null : ManagedActionStore.endedCode(action.state()),
                matched ? action.decisionReceiptId() : null,
                true,
                clock.millis());
        return true;
    }

    // The Harness answered 200, which it only does after committing the
    // decision, but Java's projection does not show it yet. The delivery
    // succeeded; the pending work is the projection's.
    private static final class DecisionNotYetProjected extends IllegalStateException {
        DecisionNotYetProjected() {
            super("The Action has no committed decision yet");
        }
    }
}
