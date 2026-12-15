package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SideQueryTarget;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Claim;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Context;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Create;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Page;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.Query;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionPrincipal;
import com.alibaba.qwen.code.managedagent.repository.ManagedSideQueries;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

@Service
public class ManagedSideQueryService {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedSideQueryService.class);
    private static final long RELEASE_GRACE_MILLIS = 30_000;
    private final ManagedSideQueries queries;
    private final ManagedAgentSettings settings;
    private final HarnessConnector harness;
    private final ExecutorService executor;
    private final Map<String, Execution> executions = new ConcurrentHashMap<>();
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;

    @Autowired(required = false)
    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    private record Execution(String tenant, String actor, String session, String query,
            SideQueryTarget target, Claim claim, AtomicBoolean submitted, long deadlineAt) {
        Map<String, Object> wireClaim() {
            return ManagedSideQueryService.wireClaim(claim);
        }
    }

    private static Map<String, Object> wireClaim(Claim claim) {
        return Map.of("instanceId", claim.instanceId(), "bootId", claim.bootId(),
                "generation", claim.generation(), "token", claim.token());
    }

    public ManagedSideQueryService(ManagedSideQueries queries, ManagedAgentSettings settings,
            HarnessConnector harness, @Qualifier("managedAgentExecutor") ExecutorService executor) {
        this.queries = queries;
        this.settings = settings;
        this.harness = harness;
        this.executor = executor;
    }

    private boolean available() {
        return settings.isSideQueriesEnabled() && settings.getSessionStore().isEnabled() && harness.supportsSideQueries();
    }

    public Context context(String tenant, String actor, String session) {
        return context(tenant, actor, null, session);
    }

    public Context context(String tenant, String actor, SessionPrincipal principal, String session) {
        var context = principal == null
                ? queries.context(tenant, actor, session)
                : queries.context(tenant, actor, principal, session);
        boolean generation = context.generationAvailable() && available();
        String reason = context.unavailableReason();
        if (context.generationAvailable() && !generation) {
            reason = settings.isSideQueriesEnabled() ? "harness_unavailable" : "side_queries_disabled";
        }
        return new Context(context.actorScopeKey(), context.contentVersion(), context.completedUserTurnCount(),
                context.mainInputBoundary(), generation && context.automaticEligible(), generation, reason,
                context.latestRecapContentVersion(), context.latestRecapUserTurnCount());
    }

    public Query create(String tenant, String actor, String session, Create request) {
        return create(tenant, actor, null, session, request);
    }

    public Query create(String tenant, String actor, SessionPrincipal principal, String session, Create request) {
        var admitted = principal == null
                ? queries.admit(tenant, actor, session, request, available())
                : queries.admit(tenant, actor, principal, session, request, available());
        if (admitted.dispatch()) {
            Query query = admitted.query();
            try {
                // Preparing may wait for a poller to claim the Session, which only a virtual thread does.
                executor.execute(() -> dispatch(tenant, actor, session, query, admitted.traceContext()));
            } catch (RejectedExecutionException shuttingDown) {
                interrupt(tenant, session, query.queryId(), "side_query_dispatch_interrupted");
            }
        }
        return principal == null
                ? queries.get(tenant, actor, session, admitted.query().queryId())
                : queries.get(tenant, actor, principal, session, admitted.query().queryId());
    }

    private void dispatch(String tenant, String actor, String session, Query query, TraceContext admission) {
        tracer.spanBuilder("managed_agent.side_query.execute").root().link(admission)
                .attribute("managed_agent.tenant_id", tenant)
                .attribute("session.id", session)
                .attribute("managed_agent.query_id", query.queryId())
                .attribute("managed_agent.side_query_kind", query.kind())
                .call(span -> {
                    dispatch(tenant, actor, session, query, span);
                    return null;
                });
    }

    private void dispatch(String tenant, String actor, String session, Query query, ManagedTracer.SpanHandle span) {
        SideQueryTarget target = null;
        Execution execution = null;
        try {
            target = harness.prepareSideQuery(tenant, session);
            Claim claim = queries.claim(tenant, session, query.queryId(), target.instanceId(), target.bootId());
            execution = new Execution(tenant, actor, session, query.queryId(), target, claim, new AtomicBoolean(),
                    query.deadlineAt());
            executions.put(query.queryId(), execution);
            submit(execution, query.deadlineAt(), span);
        } catch (RuntimeException refused) {
            span.recordSafeError(refused);
            if (execution != null) {
                release(execution);
            } else if (target != null) {
                target.close();
            }
            interrupt(tenant, session, query.queryId(), "side_query_dispatch_interrupted");
        }
    }

    private void submit(Execution execution, long deadlineAt, ManagedTracer.SpanHandle span) {
        boolean sent = false;
        try {
            String base = settings.getSessionStore().getBaseUrl().replaceAll("/+$", "");
            var frozen = queries.frozen(execution.tenant(), execution.session(), execution.query(), execution.claim());
            var body = Map.<String, Object>of("queryId", execution.query(), "sessionId", execution.session(),
                    "claim", execution.wireClaim(), "deadlineAt", deadlineAt,
                    "modelConfigDigest", frozen.modelConfigDigest(),
                    "store", Map.of("baseUrl", base + "/internal/managed-session-store/v1/sessions/"
                            + execution.session() + "/side-queries/" + execution.query(),
                            "tenantId", execution.tenant(), "token", settings.getHarness().getToken()));
            sent = true;
            var result = execution.target().submit(body);
            if (Boolean.FALSE.equals(result.get("active"))) {
                span.setAttribute("managed_agent.error_code", "side_query_owner_lost");
                span.setError("side_query_owner_lost", null);
                interrupt(execution.tenant(), execution.session(), execution.query(), "side_query_owner_lost");
                release(execution);
            }
        } catch (RuntimeException uncertain) {
            span.recordSafeError(uncertain);
            interrupt(execution.tenant(), execution.session(), execution.query(), "side_query_dispatch_interrupted");
            if (!sent) {
                release(execution);
            }
        } finally {
            execution.submitted().set(true);
        }
    }

    public Query get(String tenant, String actor, String session, String query) {
        return get(tenant, actor, null, session, query);
    }

    public Query get(String tenant, String actor, SessionPrincipal principal, String session, String query) {
        return principal == null
                ? queries.get(tenant, actor, session, query)
                : queries.get(tenant, actor, principal, session, query);
    }

    public Page list(String tenant, String actor, String session, String cursor, int limit) {
        return list(tenant, actor, null, session, cursor, limit);
    }

    public Page list(String tenant, String actor, SessionPrincipal principal, String session, String cursor, int limit) {
        return principal == null
                ? queries.list(tenant, actor, session, cursor, limit)
                : queries.list(tenant, actor, principal, session, cursor, limit);
    }

    public Query cancel(String tenant, String actor, String session, String query) {
        return cancel(tenant, actor, null, session, query);
    }

    public Query cancel(String tenant, String actor, SessionPrincipal principal, String session, String query) {
        Query cancelled = principal == null
                ? queries.cancel(tenant, actor, session, query)
                : queries.cancel(tenant, actor, principal, session, query);
        var execution = executions.get(query);
        if (execution != null) {
            dispatchAbort(() -> abort(execution));
        } else if ("cancelled".equals(cancelled.status())) {
            dispatchAbort(() -> abortRemote(tenant, session, query));
        }
        return cancelled;
    }

    private void dispatchAbort(Runnable action) {
        try {
            executor.execute(action);
        } catch (RejectedExecutionException shuttingDown) {
            action.run();
        }
    }

    private static void abort(Execution execution) {
        try {
            execution.target().cancel(execution.query(), execution.wireClaim());
        } catch (RuntimeException unavailable) {
            // SQL fencing remains authoritative when the process cannot be reached.
        }
    }

    private void abortRemote(String tenant, String session, String query) {
        try {
            Claim claim = queries.claimOf(tenant, session, query);
            if (claim != null) {
                harness.cancelSideQuery(tenant, session, query,
                        claim.instanceId(), claim.bootId(), wireClaim(claim));
            }
        } catch (RuntimeException unavailable) {
            // SQL fencing remains authoritative when the claim or process cannot be reached.
        }
    }

    @Scheduled(scheduler = "managedAgentScheduler", fixedDelay = 1000)
    public void reconcile() {
        try {
            queries.reconcileExpired();
        } catch (RuntimeException unavailable) {
            LOG.warn("Side-query expiry reconciliation failed: {}", unavailable.getClass().getSimpleName());
        }
        for (var execution : executions.values()) {
            if (!execution.submitted().get()) {
                continue;
            }
            // Bound retention by the query's own deadline plus a grace window. A
            // harness that dies mid-query makes the status probe throw transport
            // noise forever, so release (idempotent close) must not depend on a
            // successful probe or the pool Member leaks for the control plane's
            // lifetime. SQL expiry reconciliation already interrupts the row past
            // its deadline; this only frees the client-side target and count.
            if (System.currentTimeMillis() > execution.deadlineAt() + RELEASE_GRACE_MILLIS) {
                release(execution);
                continue;
            }
            boolean terminal;
            try {
                terminal = queries.get(execution.tenant(), execution.actor(), execution.session(), execution.query()).terminal();
            } catch (ManagedAgentException revoked) {
                interrupt(execution.tenant(), execution.session(), execution.query(), "side_query_owner_lost");
                terminal = true;
            } catch (RuntimeException unavailable) {
                // A transient read failure (deadlock, lock wait, pool timeout) is
                // not ownership loss; expiry reconciliation remains the backstop.
                LOG.warn("Side-query reconcile read failed for {}: {}", execution.query(),
                        unavailable.getClass().getSimpleName());
                continue;
            }
            if (terminal) {
                abort(execution);
            }
            try {
                var status = execution.target().status(execution.query(), execution.wireClaim());
                if (Boolean.FALSE.equals(status.get("active"))) {
                    if (!terminal) {
                        interrupt(execution.tenant(), execution.session(), execution.query(), "side_query_owner_lost");
                    }
                    release(execution);
                }
            } catch (RuntimeException unavailable) {
                // The connector normalizes genuine loss (unknown generation, 404)
                // to active:false; what escapes is transport noise, not revocation.
                LOG.warn("Side-query status probe failed for {}: {}", execution.query(),
                        unavailable.getClass().getSimpleName());
            }
        }
    }

    private void interrupt(String tenant, String session, String query, String reason) {
        try {
            queries.interrupt(tenant, session, query, reason);
        } catch (ManagedAgentException absent) {
            if (absent.getStatus() != 404) {
                LOG.warn("Side-query fencing failed for {}: {}", query, absent.getCode());
            }
        } catch (RuntimeException unavailable) {
            LOG.warn("Side-query fencing failed for {}: {}", query, unavailable.getClass().getSimpleName());
        }
    }

    private void release(Execution execution) {
        if (executions.remove(execution.query(), execution)) {
            execution.target().close();
        }
    }

    @PreDestroy
    public void close() {
        for (var execution : executions.values()) {
            interrupt(execution.tenant(), execution.session(), execution.query(), "side_query_owner_lost");
            abort(execution);
            release(execution);
        }
    }
}
