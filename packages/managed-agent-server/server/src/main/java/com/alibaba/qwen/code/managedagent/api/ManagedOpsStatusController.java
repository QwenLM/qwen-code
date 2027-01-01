package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedOpsSnapshotStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.annotation.JsonInclude;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.lang.Nullable;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import javax.sql.DataSource;

import java.lang.management.GarbageCollectorMXBean;
import java.lang.management.ManagementFactory;
import java.lang.management.MemoryMXBean;
import java.lang.management.MemoryUsage;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.SQLException;
import java.time.Instant;

/**
 * Internal control-plane operational snapshot (session/turn/action workload, claim backlog,
 * JVM memory/threads/GC, and Druid pool pressure). Internal surface only: the routing filter
 * confines it to the internal listener, and the Harness bearer token is its admission.
 */
@RestController
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-store", name = "enabled", havingValue = "true")
@RequestMapping("/internal/managed-ops/v1")
public class ManagedOpsStatusController {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedOpsStatusController.class);
    private static final String BEARER = "Bearer ";

    private final ManagedAgentSettings settings;
    private final ObjectProvider<ManagedOpsSnapshotStore> snapshotStoreProvider;
    private final ObjectProvider<HarnessPlacementStore> placementStoreProvider;
    private final ObjectProvider<DataSource> dataSourceProvider;
    private final boolean personalFilesDrain;

    public ManagedOpsStatusController(
            ManagedAgentSettings settings,
            ObjectProvider<ManagedOpsSnapshotStore> snapshotStoreProvider,
            ObjectProvider<HarnessPlacementStore> placementStoreProvider,
            @Qualifier("managedAgentDataSource") ObjectProvider<DataSource> dataSourceProvider,
            @Nullable ManagedLocalResourcesController localResources) {
        this.personalFilesDrain = localResources != null && localResources.supportsPersonalFilesDrain();
        this.settings = settings;
        this.snapshotStoreProvider = snapshotStoreProvider;
        this.placementStoreProvider = placementStoreProvider;
        this.dataSourceProvider = dataSourceProvider;
    }

    @GetMapping(value = "/status", produces = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<StatusResponse> status(
            @RequestHeader(value = "Authorization", required = false) String authorization) {
        authenticate(settings, authorization);

        SessionCounts sessions = null;
        TurnCounts turns = null;
        Long pendingActions = null;
        Long recoveryBlockedHeads = null;
        ClaimBacklogSummary claimBacklog = null;
        boolean workloadUnavailable = false;

        ManagedOpsSnapshotStore snapshotStore = snapshotStoreProvider.getIfAvailable();
        if (snapshotStore != null) {
            try {
                ManagedOpsSnapshotStore.WorkloadSnapshot workload = snapshotStore.readWorkload();
                sessions = new SessionCounts(workload.activeSessions(), workload.harnessPlacedSessions());
                turns = new TurnCounts(
                        workload.activeTurns(),
                        workload.actionParkedTurns(),
                        workload.recoveryBlockedTurns());
                pendingActions = workload.pendingActions();
                recoveryBlockedHeads = workload.recoveryBlockedHeads();
                HarnessPlacementStore placements = placementStoreProvider.getIfAvailable();
                if (placements != null) {
                    HarnessPlacementStore.DemandBacklog backlog = placements.demandBacklog();
                    claimBacklog = new ClaimBacklogSummary(backlog.count(), backlog.oldestAgeMillis());
                }
            } catch (RuntimeException failure) {
                LOG.warn("Failed to read control-plane workload snapshot: {}", failure.getClass().getName());
                sessions = null;
                turns = null;
                pendingActions = null;
                recoveryBlockedHeads = null;
                claimBacklog = null;
                workloadUnavailable = true;
            }
        }

        StatusResponse body = new StatusResponse(
                Instant.now().toString(),
                sessions,
                turns,
                pendingActions,
                recoveryBlockedHeads,
                claimBacklog,
                workloadUnavailable ? Boolean.TRUE : null,
                readJvmSummary(),
                readDataSourceSummary(dataSourceProvider.getIfAvailable()));

        var response = ResponseEntity.ok().cacheControl(CacheControl.noStore());
        if (personalFilesDrain) {
            response.header("X-Qwen-Personal-Files-Drain", "1");
        }
        return response.body(body);
    }

    static void authenticate(ManagedAgentSettings settings, String authorization) {
        String token = token(authorization);
        String expected = settings.getHarness() != null ? settings.getHarness().getToken() : null;
        boolean valid = token != null && expected != null && !expected.isBlank()
                && MessageDigest.isEqual(
                        token.getBytes(StandardCharsets.UTF_8),
                        expected.getBytes(StandardCharsets.UTF_8));
        if (!valid) {
            throw new ManagedAgentException(403, "managed_ops_refused", "Managed ops access was refused.");
        }
    }

    private static String token(String authorization) {
        return authorization != null && authorization.startsWith(BEARER)
                ? authorization.substring(BEARER.length()).trim() : null;
    }

    private static JvmSummary readJvmSummary() {
        MemoryMXBean memory = ManagementFactory.getMemoryMXBean();
        MemoryUsage heap = memory.getHeapMemoryUsage();
        MemoryUsage nonHeap = memory.getNonHeapMemoryUsage();
        long gcCount = 0L;
        long gcTimeMs = 0L;
        for (GarbageCollectorMXBean gc : ManagementFactory.getGarbageCollectorMXBeans()) {
            long count = gc.getCollectionCount();
            if (count >= 0L) {
                gcCount += count;
            }
            long time = gc.getCollectionTime();
            if (time >= 0L) {
                gcTimeMs += time;
            }
        }
        return new JvmSummary(
                Math.max(0L, ManagementFactory.getRuntimeMXBean().getUptime()),
                Math.max(0L, heap.getUsed()),
                Math.max(0L, heap.getCommitted()),
                heap.getMax() >= 0L ? heap.getMax() : null,
                Math.max(0L, nonHeap.getUsed()),
                Math.max(0, ManagementFactory.getThreadMXBean().getThreadCount()),
                gcCount,
                gcTimeMs);
    }

    private static DataSourceSummary readDataSourceSummary(DataSource source) {
        try {
            DruidDataSource druid = unwrapDruid(source);
            if (druid == null) {
                return null;
            }
            return new DataSourceSummary(
                    Math.max(0, druid.getActiveCount()),
                    Math.max(0, druid.getPoolingCount()),
                    Math.max(0, druid.getMaxActive()),
                    Math.max(0, druid.getWaitThreadCount()),
                    Math.max(0L, druid.getConnectErrorCount()));
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static DruidDataSource unwrapDruid(DataSource source) {
        if (source instanceof DruidDataSource druid) {
            return druid;
        }
        if (source == null) {
            return null;
        }
        try {
            if (source.isWrapperFor(DruidDataSource.class)) {
                return source.unwrap(DruidDataSource.class);
            }
        } catch (SQLException ignored) {
            return null;
        }
        return null;
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record StatusResponse(
            String capturedAt,
            SessionCounts sessions,
            TurnCounts turns,
            Long pendingActions,
            Long recoveryBlockedHeads,
            ClaimBacklogSummary claimBacklog,
            Boolean workloadUnavailable,
            JvmSummary jvm,
            DataSourceSummary dataSource) {
    }

    public record SessionCounts(long active, long harnessPlaced) {
    }

    public record TurnCounts(long active, long actionParked, long recoveryBlocked) {
    }

    public record ClaimBacklogSummary(long count, long oldestAgeMs) {
    }

    public record JvmSummary(
            long uptimeMs,
            long heapUsedBytes,
            long heapCommittedBytes,
            Long heapMaxBytes,
            long nonHeapUsedBytes,
            int liveThreads,
            long gcCount,
            long gcTimeMs) {
    }

    public record DataSourceSummary(
            int active,
            int idle,
            int maxActive,
            int waitThreads,
            long connectErrors) {
    }
}
