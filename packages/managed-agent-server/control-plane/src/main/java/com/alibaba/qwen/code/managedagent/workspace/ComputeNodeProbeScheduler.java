package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.repository.ComputeNodeStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import jakarta.annotation.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

/** Periodically probes dynamically registered SSH compute nodes with consecutive-failure debouncing. */
@Component
public class ComputeNodeProbeScheduler {
    static final int OFFLINE_FAILURE_THRESHOLD = 3;
    private static final Logger LOG = LoggerFactory.getLogger(ComputeNodeProbeScheduler.class);

    private final ManagedAgentSettings properties;
    private final ComputeNodeStore store;
    private final SshWorkspaceService ssh;
    private final Clock clock;
    private final Map<String, AtomicInteger> consecutiveFailures = new ConcurrentHashMap<>();
    private volatile long lastScanAtMs;

    @Autowired
    public ComputeNodeProbeScheduler(
            ManagedAgentSettings properties,
            @Nullable ComputeNodeStore store,
            @Nullable SshWorkspaceService ssh,
            @Qualifier("managedAgentClock") Clock clock) {
        this.properties = properties;
        this.store = store;
        this.ssh = ssh;
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    @Scheduled(fixedDelay = 5_000L)
    public void tick() {
        var sshSettings = properties.getRuntimeBroker().getSsh();
        int intervalSeconds = sshSettings.getProbeIntervalSeconds();
        if (!sshSettings.isEnabled() || !sshSettings.isDynamicNodesEnabled()
                || intervalSeconds <= 0 || store == null || ssh == null || !ssh.configured()) {
            return;
        }
        long now = clock.millis();
        if (lastScanAtMs > 0 && now - lastScanAtMs < intervalSeconds * 1_000L) {
            return;
        }
        lastScanAtMs = now;
        probeAllOnce();
    }

    public void probeAllOnce() {
        if (store == null || ssh == null || !ssh.configured()) {
            return;
        }
        for (ComputeNodeStore.Record record : store.listAll()) {
            if (ComputeNodeStore.STATUS_DISABLED.equals(record.status())) {
                continue;
            }
            probeSingle(record);
        }
    }

    void probeSingle(ComputeNodeStore.Record record) {
        String key = record.tenantId() + ":" + record.nodeId();
        String actor = record.allowedActors().isEmpty() ? "system-probe" : record.allowedActors().getFirst();
        try {
            var summary = ssh.probeNode(record.tenantId(), actor, record.nodeId());
            boolean failed = summary.telemetry() != null && summary.telemetry().containsKey("errorCode");
            if (!failed) {
                consecutiveFailures.remove(key);
                return;
            }
            int strikes = consecutiveFailures.computeIfAbsent(key, ignored -> new AtomicInteger()).incrementAndGet();
            // SshWorkspaceService.probeNode immediately transitions ONLINE -> OFFLINE on failure;
            // restore ONLINE until consecutive failures reach OFFLINE_FAILURE_THRESHOLD.
            if (strikes < OFFLINE_FAILURE_THRESHOLD
                    && ComputeNodeStore.STATUS_ONLINE.equals(record.status())) {
                store.recordProbe(record.tenantId(), record.nodeId(),
                        ComputeNodeStore.STATUS_ONLINE, clock.millis(), summary.telemetry());
            }
        } catch (RuntimeException failure) {
            int strikes = consecutiveFailures.computeIfAbsent(key, ignored -> new AtomicInteger()).incrementAndGet();
            LOG.debug("Background node probe failed tenant={} node={} strikes={}",
                    record.tenantId(), record.nodeId(), strikes, failure);
            if (strikes >= OFFLINE_FAILURE_THRESHOLD
                    && ComputeNodeStore.STATUS_ONLINE.equals(record.status())) {
                store.recordProbe(record.tenantId(), record.nodeId(),
                        ComputeNodeStore.STATUS_OFFLINE, clock.millis(),
                        Map.of("errorCode", "ssh_probe_failed"));
            }
        }
    }
}
