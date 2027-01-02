package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.PendingPage;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.WakeCursor;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.stereotype.Service;

import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicInteger;

@Service
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-store", name = "enabled", havingValue = "true")
public class WakeRecovery {
    private static final Logger LOG = LoggerFactory.getLogger(WakeRecovery.class);
    private final WakeRecoveryStore store;
    private final HarnessConnector harness;
    private final ChildResultRelayStore records;
    private final ManagedAgentSettings.WakeRecovery settings;
    private final String defaultWorkspace;
    private final Executor executor;
    private final int spreadSeed;
    private final Set<String> inFlight = ConcurrentHashMap.newKeySet();
    private final ConcurrentHashMap<String, Integer> inFlightByTenant = new ConcurrentHashMap<>();
    private final AtomicInteger reserved = new AtomicInteger();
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
                ThreadLocalRandom.current().nextInt(1, Integer.MAX_VALUE));
    }

    public WakeRecovery(WakeRecoveryStore store, HarnessConnector harness,
            ChildResultRelayStore records, ManagedAgentSettings properties) {
        this(store, harness, records, properties, Runnable::run, 0);
    }

    WakeRecovery(WakeRecoveryStore store, HarnessConnector harness,
            ChildResultRelayStore records, ManagedAgentSettings properties,
            Executor executor, int spreadSeed) {
        this.store = store;
        this.harness = harness;
        this.records = records;
        this.settings = properties.getWakeRecovery();
        this.defaultWorkspace = StringUtils.defaultIfBlank(properties.getSessionStore().getWorkspaceId(),
                properties.getRuntimeBroker().getWorkspaceId());
        this.executor = executor;
        this.spreadSeed = spreadSeed;
    }

    @Scheduled(scheduler = "wakeRecoveryScheduler", fixedDelayString = "${qwen.managed-agent.wake-recovery.scan-delay:2s}")
    public void scan() {
        if (!harness.isAvailable()) {
            return;
        }
        var suspectBoots = store.suspectBoots();
        int threads = Math.max(1, settings.getThreads());
        int maxInFlight = threads + Math.max(1, settings.getQueueCapacity());
        int pageSize = Math.max(1, settings.getPageSize());
        int pagesPerScan = Math.max(1, settings.getPagesPerScan());
        long claimRetryMs = Math.max(1L, settings.getClaimRetryDelay().toMillis());
        Set<String> saturatedTenants = saturatedTenants(threads);
        boolean unrestricted = false;
        WakeCursor cursor = null;
        int pagesProcessed = 0;
        int maxFetches = pagesPerScan + 2;
        int fetches = 0;
        boolean allowExtraFetch = false;
        while ((pagesProcessed < pagesPerScan || allowExtraFetch) && fetches < maxFetches
                && harness.isAvailable() && reserved.get() < maxInFlight) {
            allowExtraFetch = false;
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
            boolean rejected = false;
            for (int offset = 0; offset < candidates.size(); offset++) {
                if (!harness.isAvailable() || reserved.get() >= maxInFlight) {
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
                    rejected = true;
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
            if (rejected) {
                break;
            }
            if (tenantHitFairCap && !unrestricted) {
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
    }

    private void recoverClaimed(String key, Candidate candidate, long claimRetryMs) {
        try {
            if (!store.claim(candidate, claimRetryMs)) {
                return;
            }
            // A stamped head's seal already proved a due input at this
            // revision; only an unstamped head needs the journal replay.
            if (!candidate.stamped()) {
                var proof = store.hasPendingInput(candidate);
                if (proof.isEmpty()) {
                    long deferAt = store.deferredUntil(candidate);
                    if (deferAt > 0L) {
                        store.deferUntil(candidate, deferAt);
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
                    metrics.recordRecovery("wake", "ok");
                } catch (RuntimeException failure) {
                    metrics.recordRecovery("wake", "deferred");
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
