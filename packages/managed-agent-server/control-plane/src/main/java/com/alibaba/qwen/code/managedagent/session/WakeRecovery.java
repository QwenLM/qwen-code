package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.session.HarnessConflictCodes;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapacityFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessGenerationFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessMutationUnknownFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessProtocolFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessSessionRefusedFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessTransportFailure;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.PendingPage;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.WakeCursor;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.core.JsonProcessingException;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.time.Clock;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

@Service
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-store", name = "enabled", havingValue = "true")
public class WakeRecovery {
    private static final Logger LOG = LoggerFactory.getLogger(WakeRecovery.class);
    private static final long MAX_CAPACITY_BACKOFF_MS = 5_000L;
    private static final int MAX_CAUSE_DEPTH = 16;
    private static final String OPEN_FAILURE_CODE = "managed_session_open_failed";
    private static final String TENANT_GUARD_CONTENDED_REASON = "tenant_guard_contended";
    private final WakeRecoveryStore store;
    private final HarnessConnector harness;
    private final ChildResultRelayStore records;
    private final ManagedAgentSettings.WakeRecovery settings;
    private final String defaultWorkspace;
    private final Executor executor;
    private final int spreadSeed;
    private final Clock clock;
    private final Set<String> inFlight = ConcurrentHashMap.newKeySet();
    private final ConcurrentHashMap<String, Integer> inFlightByTenant = new ConcurrentHashMap<>();
    private final AtomicInteger reserved = new AtomicInteger();
    private final AtomicLong capacityBackoffUntilMillis = new AtomicLong();
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;
    private volatile ManagedMetrics metrics = ManagedMetrics.NOOP;

    @Autowired(required = false)
    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    @Autowired(required = false)
    public void configureMetrics(ManagedMetrics value) {
        this.metrics = value == null ? ManagedMetrics.NOOP : value;
    }

    @Autowired
    public WakeRecovery(WakeRecoveryStore store, HarnessConnector harness,
            ChildResultRelayStore records, ManagedAgentSettings properties,
            @Qualifier("wakeRecoveryExecutor") ThreadPoolTaskExecutor pool) {
        this(store, harness, records, properties, pool.getThreadPoolExecutor(),
                ThreadLocalRandom.current().nextInt(1, Integer.MAX_VALUE), Clock.systemUTC());
    }

    public WakeRecovery(WakeRecoveryStore store, HarnessConnector harness,
            ChildResultRelayStore records, ManagedAgentSettings properties) {
        this(store, harness, records, properties, Runnable::run, 0, Clock.systemUTC());
    }

    WakeRecovery(WakeRecoveryStore store, HarnessConnector harness,
            ChildResultRelayStore records, ManagedAgentSettings properties,
            Executor executor, int spreadSeed) {
        this(store, harness, records, properties, executor, spreadSeed, Clock.systemUTC());
    }

    WakeRecovery(WakeRecoveryStore store, HarnessConnector harness,
            ChildResultRelayStore records, ManagedAgentSettings properties,
            Executor executor, int spreadSeed, Clock clock) {
        this.store = store;
        this.harness = harness;
        this.records = records;
        this.settings = properties.getWakeRecovery();
        this.defaultWorkspace = StringUtils.defaultIfBlank(properties.getSessionStore().getWorkspaceId(),
                properties.getRuntimeBroker().getWorkspaceId());
        this.executor = executor;
        this.spreadSeed = spreadSeed;
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    @Scheduled(scheduler = "wakeRecoveryScheduler", fixedDelayString = "${qwen.managed-agent.wake-recovery.scan-delay:2s}")
    public void scan() {
        if (!harness.isAvailable()) {
            return;
        }
        int threads = Math.max(1, settings.getThreads());
        int maxInFlight = threads + Math.max(1, settings.getQueueCapacity());
        int pageSize = Math.max(1, settings.getPageSize());
        int pagesPerScan = Math.max(1, settings.getPagesPerScan());
        long claimRetryMs = Math.max(1L, settings.getClaimRetryDelay().toMillis());
        if (isCapacityBackedOff()) {
            metrics.recordRecovery("wake", "capacity_backoff");
            return;
        }
        if (reserved.get() >= maxInFlight) {
            metrics.recordRecovery("wake", "backpressure");
            return;
        }
        var suspectBoots = store.suspectBoots();
        Set<String> saturatedTenants = saturatedTenants(threads);
        boolean unrestricted = false;
        WakeCursor cursor = null;
        int pagesProcessed = 0;
        int maxFetches = pagesPerScan + 2;
        int fetches = 0;
        boolean allowExtraFetch = false;
        boolean backpressureHit = false;
        boolean capacityBackoffHit = false;
        while ((pagesProcessed < pagesPerScan || allowExtraFetch) && fetches < maxFetches
                && harness.isAvailable()) {
            allowExtraFetch = false;
            if (isCapacityBackedOff()) {
                capacityBackoffHit = true;
                break;
            }
            if (reserved.get() >= maxInFlight) {
                backpressureHit = true;
                break;
            }
            Set<String> excludedTenants = unrestricted ? Set.of() : Set.copyOf(saturatedTenants);
            PendingPage page = store.findPendingPage(
                    defaultWorkspace, pageSize, Set.copyOf(inFlight), excludedTenants, cursor, suspectBoots);
            fetches++;
            List<Candidate> candidates = page == null || page.candidates() == null
                    ? List.of() : page.candidates();
            if (candidates.isEmpty()) {
                if (!unrestricted && !excludedTenants.isEmpty()) {
                    unrestricted = true;
                    cursor = null;
                    allowExtraFetch = true;
                    continue;
                }
                break;
            }
            pagesProcessed++;
            int start = spreadSeed == 0 || candidates.size() <= 1
                    ? 0 : Math.floorMod(spreadSeed + fetches, candidates.size());
            boolean enforceFairSlice = !unrestricted;
            boolean tenantHitFairCap = false;
            for (int offset = 0; offset < candidates.size(); offset++) {
                if (!harness.isAvailable()) {
                    break;
                }
                if (isCapacityBackedOff()) {
                    capacityBackoffHit = true;
                    break;
                }
                if (reserved.get() >= maxInFlight) {
                    backpressureHit = true;
                    break;
                }
                Candidate candidate = candidates.get((start + offset) % candidates.size());
                if (enforceFairSlice && tenantInFlight(candidate.tenantId()) >= threads) {
                    saturatedTenants.add(candidate.tenantId());
                    tenantHitFairCap = true;
                    continue;
                }
                String key = sessionKey(candidate);
                if (!tryReserve(key, candidate.tenantId(), maxInFlight)) {
                    if (reserved.get() >= maxInFlight) {
                        backpressureHit = true;
                        break;
                    }
                    continue;
                }
                boolean submitted = false;
                try {
                    executor.execute(() -> recoverClaimed(key, candidate, claimRetryMs));
                    submitted = true;
                    if (enforceFairSlice && tenantInFlight(candidate.tenantId()) >= threads) {
                        saturatedTenants.add(candidate.tenantId());
                        tenantHitFairCap = true;
                    }
                } catch (RejectedExecutionException queueFull) {
                    LOG.debug("wake recovery executor rejected tenant={} session={}",
                            candidate.tenantId(), candidate.sessionId());
                    backpressureHit = true;
                    break;
                } catch (RuntimeException failure) {
                    LOG.warn("wake recovery deferred tenant={} session={} failure={}", candidate.tenantId(),
                            candidate.sessionId(), failure.getMessage(), failure);
                } finally {
                    if (!submitted) {
                        releaseReservation(key, candidate.tenantId());
                    }
                }
            }
            if (capacityBackoffHit || backpressureHit) {
                break;
            }
            if (tenantHitFairCap && !unrestricted) {
                if (fetches < maxFetches && harness.isAvailable()
                        && !isCapacityBackedOff() && reserved.get() < maxInFlight) {
                    metrics.recordRecovery("wake", "fair_yield");
                }
                // Re-query from the front excluding newly saturated tenants so waiting tenants run on this tick.
                cursor = null;
                allowExtraFetch = true;
                continue;
            }
            if (candidates.size() < pageSize || page.nextCursor() == null) {
                if (!unrestricted && !saturatedTenants.isEmpty()) {
                    unrestricted = true;
                    cursor = null;
                    allowExtraFetch = true;
                    continue;
                }
                break;
            }
            cursor = page.nextCursor();
        }
        if (capacityBackoffHit) {
            metrics.recordRecovery("wake", "capacity_backoff");
        } else if (backpressureHit) {
            metrics.recordRecovery("wake", "backpressure");
        }
    }

    private void recoverClaimed(String key, Candidate candidate, long claimRetryMs) {
        try {
            if (isCapacityBackedOff()) {
                return;
            }
            if (!store.claim(candidate, claimRetryMs)) {
                return;
            }
            // A stamped head's seal already proved a due input at this
            // revision; only an unstamped head needs the journal replay.
            if (!candidate.stamped()) {
                var proof = store.hasPendingInput(candidate);
                if (proof.isEmpty()) {
                    long deferAt = store.deferredUntil(candidate);
                    if (deferAt > 0L && store.deferUntil(candidate, deferAt)) {
                        metrics.recordRecovery("wake", "deferred_loop");
                    }
                    return;
                }
                boolean pending = proof.get();
                if (!store.recordPending(candidate, pending) || !pending) {
                    return;
                }
            }
            if (candidate.parentSessionId() != null) {
                var run = records.childRunBody(candidate.tenantId(), candidate.parentSessionId(),
                        candidate.parentChildRunId());
                if (run == null) {
                    throw new IllegalStateException("Child wake recovery cannot read its parent run");
                }
                if (ManagedExtensionRecords.isTerminalRunState(run.path("run").path("state").asText())
                        || run.path("stopRequested").asBoolean()) {
                    store.recordPending(candidate, false);
                    return;
                }
            }
            try (var span = tracer.spanBuilder("managed_agent.turn.wake")
                    .root()
                    .link(parkedTurn(candidate))
                    .attribute("managed_agent.tenant_id", candidate.tenantId())
                    .attribute("session.id", candidate.sessionId())
                    .attribute("managed_agent.recovery_kind", "wake_recovery")
                    .start()) {
                try {
                    harness.recoverForWake(candidate.tenantId(), candidate.sessionId());
                    clearCapacityBackoff();
                    metrics.recordRecovery("wake", "ok");
                } catch (RuntimeException failure) {
                    metrics.recordRecovery("wake", "deferred");
                    if (isCapacityRejection(failure)) {
                        triggerCapacityBackoff(claimRetryMs);
                        metrics.recordRecovery("wake", "capacity_backoff");
                    }
                    span.recordSafeError(failure);
                    throw failure;
                }
            }
            LOG.info("wake recovery attached tenant={} session={}", candidate.tenantId(), candidate.sessionId());
        } catch (RuntimeException failure) {
            LOG.warn("wake recovery deferred tenant={} session={} failure={}", candidate.tenantId(),
                    candidate.sessionId(), failure.getMessage(), failure);
        } finally {
            releaseReservation(key, candidate.tenantId());
        }
    }

    static boolean isCapacityRejection(Throwable error) {
        int depth = 0;
        for (Throwable current = error; current != null && depth < MAX_CAUSE_DEPTH;
                current = current.getCause(), depth++) {
            // HarnessClaimWait is normal pull-mode demand registration on platform threads, not pool overload.
            if (current instanceof HarnessClaimWait) {
                return false;
            }
            if (current instanceof HarnessCapacityFailure
                    || current instanceof HarnessTransportFailure
                    || current instanceof HarnessGenerationFailure) {
                return true;
            }
            if (current instanceof ManagedAgentException managed) {
                return isTransientCapacityStatus(managed.getStatus());
            }
            if (current instanceof RuntimeBrokerException broker) {
                return broker.isRetryable() && isTransientCapacityStatus(broker.getStatusCode());
            }
            if (current instanceof HarnessHttpFailure http) {
                String code = http.getErrorCode() != null
                        ? http.getErrorCode() : HarnessConflictCodes.bodyCode(http.getResponseBody());
                if (isHarnessCapacityCode(code)) {
                    return true;
                }
                if (OPEN_FAILURE_CODE.equals(code)) {
                    return isTransientCapacityStatus(http.getStatusCode())
                            && TENANT_GUARD_CONTENDED_REASON.equals(http.getBodyField("reason"));
                }
                return isTransientCapacityStatus(http.getStatusCode());
            }
            if (current instanceof HarnessSessionRefusedFailure refusal) {
                if (isHarnessCapacityCode(refusal.getCode())) {
                    return true;
                }
                if (OPEN_FAILURE_CODE.equals(refusal.getCode())) {
                    return isTransientCapacityStatus(refusal.getStatusCode())
                            && TENANT_GUARD_CONTENDED_REASON.equals(refusal.getReason());
                }
                return isTransientCapacityStatus(refusal.getStatusCode());
            }
            if (current instanceof HarnessProtocolFailure) {
                return false;
            }
            if (current instanceof HarnessMutationUnknownFailure unknown
                    && unknown.getCause() instanceof IOException io
                    && !(io instanceof JsonProcessingException)) {
                return true;
            }
        }
        return false;
    }

    private static boolean isTransientCapacityStatus(int status) {
        return status == 503 || status == 429;
    }

    private static boolean isHarnessCapacityCode(String code) {
        return "hosted_session_open_busy".equals(code)
                || "hosted_harness_quiescing".equals(code);
    }

    private void triggerCapacityBackoff(long claimRetryMs) {
        long backoffMs = Math.min(Math.max(1L, claimRetryMs), MAX_CAPACITY_BACKOFF_MS);
        long until = clock.millis() + backoffMs;
        capacityBackoffUntilMillis.accumulateAndGet(until, Math::max);
    }

    private void clearCapacityBackoff() {
        if (capacityBackoffUntilMillis.get() != 0L) {
            capacityBackoffUntilMillis.set(0L);
        }
    }

    private boolean isCapacityBackedOff() {
        long until = capacityBackoffUntilMillis.get();
        return until > 0L && clock.millis() < until;
    }

    private boolean tryReserve(String key, String tenantId, int maxInFlight) {
        if (!inFlight.add(key)) {
            return false;
        }
        while (true) {
            int current = reserved.get();
            if (current >= maxInFlight) {
                inFlight.remove(key);
                return false;
            }
            if (reserved.compareAndSet(current, current + 1)) {
                inFlightByTenant.merge(tenantId, 1, Integer::sum);
                return true;
            }
        }
    }

    private void releaseReservation(String key, String tenantId) {
        inFlight.remove(key);
        reserved.decrementAndGet();
        inFlightByTenant.computeIfPresent(tenantId, (ignored, count) -> count <= 1 ? null : count - 1);
    }

    private int tenantInFlight(String tenantId) {
        return inFlightByTenant.getOrDefault(tenantId, 0);
    }

    private Set<String> saturatedTenants(int fairSlice) {
        Set<String> saturated = new HashSet<>();
        inFlightByTenant.forEach((tenant, count) -> {
            if (count >= fairSlice) {
                saturated.add(tenant);
            }
        });
        return saturated;
    }

    private static String sessionKey(Candidate candidate) {
        return candidate.tenantId() + '\0' + candidate.sessionId();
    }

    /** The wake's link target, or null: a failed lookup costs the link, never the wake. */
    private TraceContext parkedTurn(Candidate candidate) {
        if (!tracer.isEnabled()) {
            return null;
        }
        try {
            return store.latestTurnTraceContext(candidate);
        } catch (RuntimeException unavailable) {
            LOG.debug("wake trace link unavailable tenant={} session={}", candidate.tenantId(),
                    candidate.sessionId(), unavailable);
            return null;
        }
    }
}
