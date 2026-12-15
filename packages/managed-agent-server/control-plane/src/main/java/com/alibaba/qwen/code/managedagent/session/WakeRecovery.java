package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

@Service
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-store", name = "enabled", havingValue = "true")
public class WakeRecovery {
    private static final Logger LOG = LoggerFactory.getLogger(WakeRecovery.class);
    private static final int SCAN_LIMIT = 8;
    private final WakeRecoveryStore store;
    private final HarnessConnector harness;
    private final ChildResultRelayStore records;
    private final String defaultWorkspace;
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

    public WakeRecovery(WakeRecoveryStore store, HarnessConnector harness,
            ChildResultRelayStore records, ManagedAgentSettings properties) {
        this.store = store;
        this.harness = harness;
        this.records = records;
        defaultWorkspace = StringUtils.defaultIfBlank(properties.getSessionStore().getWorkspaceId(),
                properties.getRuntimeBroker().getWorkspaceId());
    }

    @Scheduled(scheduler = "wakeRecoveryScheduler", fixedDelayString = "${qwen.managed-agent.wake-recovery.scan-delay:2s}")
    public void scan() {
        if (!harness.isAvailable()) {
            return;
        }
        for (var candidate : store.findPending(defaultWorkspace, SCAN_LIMIT)) {
            try {
                if (!store.claim(candidate)) {
                    continue;
                }
                // A stamped head's seal already proved a due input at this
                // revision; only an unstamped head needs the journal replay.
                if (!candidate.stamped()) {
                    var proof = store.hasPendingInput(candidate);
                    if (proof.isEmpty()) {
                        continue;
                    }
                    boolean pending = proof.get();
                    if (!store.recordPending(candidate, pending) || !pending) {
                        continue;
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
                        continue;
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
            }
        }
    }

    /** The wake's link target, or null: a failed lookup costs the link, never the wake. */
    private TraceContext parkedTurn(WakeRecoveryStore.Candidate candidate) {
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
