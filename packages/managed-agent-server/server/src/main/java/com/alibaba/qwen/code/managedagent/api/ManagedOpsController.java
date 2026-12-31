package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.ClusterStoreSummary;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessBootSummary;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessContractSummary;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessDrainResult;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessFleetSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.OpsAuditRecord;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.QueuesSummarySnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RecoveryBindingItem;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RecoveryCleanupRetryItem;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RecoveryInboxSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RecoveryStorageFenceItem;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RuntimeWorkSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantThrottleResult;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantTopEntry;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantTopSnapshot;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.session.ManagedOpsService;
import com.alibaba.qwen.code.managedagent.session.SessionEventHub;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import io.micrometer.core.instrument.distribution.ValueAtPercentile;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.lang.management.ManagementFactory;
import java.lang.management.MemoryUsage;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.TimeUnit;

/**
 * Internal-only platform fleet operations API (Surface B, {@code /internal/managed-ops/v1/*}).
 * Every endpoint requires the internal surface and a verified {@link OperatorCredential}.
 */
@RestController
@RequestMapping("/internal/managed-ops/v1")
public final class ManagedOpsController {
    private static final String OPERATOR_ID_HEADER = "X-Qwen-Operator-Id";
    private static final String API_CSP = "default-src 'none'; frame-ancestors 'none'";
    private static final List<String> TIMER_METRICS = List.of(
            "managed.turn.claim.wait",
            "managed.harness.exchange.queue.wait",
            "managed.harness.exchange.execution",
            "managed.runtime.provision.duration",
            "managed.event.delivery.lag",
            "managed.http.requests",
            "managed.event.transport.wake.latency");
    private static final List<String> COUNTER_METRICS = List.of(
            "managed.turn.dispatch.retries",
            "managed.turn.recovery",
            "managed.harness.exchange.rejected",
            "managed.harness.exchange.timeout",
            "managed.acp.ws.upgrade.rejected",
            "managed.acp.ws.fallback.count",
            "managed.event.transport.send.failures",
            "managed.event.transport.retry.dropped");
    private static final List<String> GAUGE_METRICS = List.of(
            "managed.harness.exchange.inflight",
            "managed.acp.ws.connections.active",
            "managed.event.transport.retry.queue.depth");

    private final ManagedOpsService opsService;
    private final ManagedAgentProperties properties;
    private final ServerProperties server;
    private final SessionEventHub eventHub;
    private final ObjectProvider<MeterRegistry> meterRegistryProvider;

    public ManagedOpsController(ManagedOpsService opsService, ManagedAgentProperties properties,
            ServerProperties server, SessionEventHub eventHub,
            ObjectProvider<MeterRegistry> meterRegistryProvider) {
        this.opsService = Objects.requireNonNull(opsService, "opsService");
        this.properties = Objects.requireNonNull(properties, "properties");
        this.server = Objects.requireNonNull(server, "server");
        this.eventHub = Objects.requireNonNull(eventHub, "eventHub");
        this.meterRegistryProvider = Objects.requireNonNull(meterRegistryProvider, "meterRegistryProvider");
    }

    @GetMapping("/cluster/summary")
    public ResponseEntity<Map<String, Object>> clusterSummary(HttpServletRequest request) {
        OperatorCredential.require(request, properties, server);
        ClusterStoreSummary store = opsService.getClusterStoreSummary();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("capturedAt", store.capturedAtMs());
        body.put("store", storeSummaryMap(store));
        body.put("replica", replicaRuntimeMap());
        body.put("metrics", micrometerSnapshot(meterRegistryProvider.getIfAvailable()));
        return noStoreOk(body);
    }

    @GetMapping("/harness/fleet")
    public ResponseEntity<Map<String, Object>> harnessFleet(HttpServletRequest request) {
        OperatorCredential.require(request, properties, server);
        HarnessFleetSnapshot snapshot = opsService.getHarnessFleet();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("capturedAt", snapshot.capturedAtMs());
        body.put("instances", snapshot.instances().stream().map(ManagedOpsController::harnessBootMap).toList());
        body.put("contracts", snapshot.contracts().stream().map(ManagedOpsController::harnessContractMap).toList());
        Map<String, Object> queue = new LinkedHashMap<>();
        queue.put("pending", snapshot.requestQueue().pending());
        queue.put("delivered", snapshot.requestQueue().delivered());
        queue.put("expired", snapshot.requestQueue().expired());
        body.put("requestQueue", queue);
        return noStoreOk(body);
    }

    @PostMapping(value = "/harness/{instanceId}:drain", consumes = "application/json")
    public ResponseEntity<Map<String, Object>> drainHarness(
            @PathVariable("instanceId") String instanceId,
            @RequestBody(required = false) DrainRequest body,
            HttpServletRequest request) {
        OperatorCredential.require(request, properties, server);
        if (body == null) {
            throw new ManagedAgentException(400, "invalid_request", "Request body is required.");
        }
        HarnessDrainResult result = opsService.drainHarness(
                instanceId,
                body.draining(),
                body.reason(),
                body.idempotencyKey(),
                operatorPrincipal(request));
        Map<String, Object> response = new LinkedHashMap<>();
        response.put("auditId", result.auditId());
        response.put("instanceId", result.instanceId());
        response.put("draining", result.draining());
        response.put("reason", result.reason());
        response.put("operatorPrincipal", result.operatorPrincipal());
        response.put("updatedAt", result.updatedAtMs());
        response.put("replayed", result.replayed());
        return noStoreOk(response);
    }

    @GetMapping("/recovery/inbox")
    public ResponseEntity<Map<String, Object>> recoveryInbox(
            @RequestParam(name = "cursor", required = false) String cursor,
            @RequestParam(name = "limit", required = false) Integer limit,
            HttpServletRequest request) {
        OperatorCredential.require(request, properties, server);
        RecoveryInboxSnapshot snapshot = opsService.getRecoveryInbox(cursor, limit);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("capturedAt", snapshot.capturedAtMs());
        body.put("bindingCountsByProvisioner", snapshot.bindingCountsByProvisioner());
        body.put("bindings", snapshot.bindings().stream().map(ManagedOpsController::recoveryBindingMap).toList());
        body.put("storageFences",
                snapshot.storageFences().stream().map(ManagedOpsController::storageFenceMap).toList());
        body.put("cleanupRetries",
                snapshot.cleanupRetries().stream().map(ManagedOpsController::cleanupRetryMap).toList());
        body.put("nextCursor", snapshot.nextCursor());
        return noStoreOk(body);
    }

    @GetMapping("/tenants/top")
    public ResponseEntity<Map<String, Object>> topTenants(
            @RequestParam(name = "sortBy", required = false) String sortBy,
            @RequestParam(name = "limit", required = false) Integer limit,
            HttpServletRequest request) {
        OperatorCredential.require(request, properties, server);
        TenantTopSnapshot snapshot = opsService.getTopTenants(sortBy, limit);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("capturedAt", snapshot.capturedAtMs());
        body.put("sortBy", snapshot.sortBy());
        body.put("limit", snapshot.limit());
        body.put("cached", snapshot.cached());
        body.put("items", snapshot.items().stream().map(ManagedOpsController::tenantTopMap).toList());
        return noStoreOk(body);
    }

    @PostMapping(value = "/tenants/{tenantId}/throttle", consumes = "application/json")
    public ResponseEntity<Map<String, Object>> throttleTenant(
            @PathVariable("tenantId") String tenantId,
            @RequestBody(required = false) ThrottleRequest body,
            HttpServletRequest request) {
        OperatorCredential.require(request, properties, server);
        if (body == null) {
            throw new ManagedAgentException(400, "invalid_request", "Request body is required.");
        }
        TenantThrottleResult result = opsService.throttleTenant(
                tenantId,
                body.maxActiveTurns(),
                body.expiresAt(),
                body.reason(),
                body.idempotencyKey(),
                operatorPrincipal(request));
        Map<String, Object> response = new LinkedHashMap<>();
        response.put("auditId", result.auditId());
        response.put("tenantId", result.tenantId());
        response.put("throttled", result.throttled());
        response.put("maxActiveTurns", result.maxActiveTurns());
        response.put("expiresAt", result.expiresAtMs());
        response.put("reason", result.reason());
        response.put("operatorPrincipal", result.operatorPrincipal());
        response.put("updatedAt", result.updatedAtMs());
        response.put("replayed", result.replayed());
        return noStoreOk(response);
    }

    /** Lets a platform ask whether a container that it wants to delete still runs something. */
    @GetMapping("/runtime/work")
    public ResponseEntity<Map<String, Object>> runtimeWork(
            @RequestParam(name = "provisionRequestId", required = false) String provisionRequestId,
            HttpServletRequest request) {
        OperatorCredential.require(request, properties, server);
        RuntimeWorkSnapshot work = opsService.getRuntimeWork(provisionRequestId);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("capturedAt", work.capturedAtMs());
        body.put("provisionRequestId", work.provisionRequestId());
        body.put("runningToolCalls", work.runningToolCalls());
        body.put("backgroundRuns", work.backgroundRuns());
        return noStoreOk(body);
    }

    @GetMapping("/queues/summary")
    public ResponseEntity<Map<String, Object>> queuesSummary(HttpServletRequest request) {
        OperatorCredential.require(request, properties, server);
        QueuesSummarySnapshot snapshot = opsService.getQueuesSummary();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("capturedAt", snapshot.capturedAtMs());
        Map<String, Object> operations = new LinkedHashMap<>();
        operations.put("byState", snapshot.operationsByState());
        operations.put("pendingByKind", snapshot.pendingOperationsByKind());
        operations.put("pendingTotal", snapshot.pendingOperations());
        operations.put("expiredLeaseTotal", snapshot.expiredLeaseOperations());
        body.put("operations", operations);
        Map<String, Object> schedules = new LinkedHashMap<>();
        schedules.put("active", snapshot.activeSchedules());
        schedules.put("paused", snapshot.pausedSchedules());
        schedules.put("blocked", snapshot.blockedSchedules());
        schedules.put("due", snapshot.dueSchedules());
        schedules.put("failedOccurrences24h", snapshot.failedScheduleOccurrences24h());
        schedules.put("maxSlotsPerTick", properties.getAutomation().getMaxSlotsPerTick());
        body.put("schedules", schedules);
        Map<String, Object> deliveries = new LinkedHashMap<>();
        deliveries.put("pending", snapshot.pendingDeliveries());
        deliveries.put("deadLetter", snapshot.deadLetterDeliveries());
        deliveries.put("deadLetterByKind", snapshot.deadLetterDeliveriesByKind());
        body.put("deliveries", deliveries);
        Map<String, Object> journal = new LinkedHashMap<>();
        journal.put("packLagSessions", snapshot.journalPackLagSessions());
        journal.put("maxPackLagRevisions", snapshot.maxJournalPackLagRevisions());
        body.put("journal", journal);
        body.put("recentAuditLogs",
                snapshot.recentAuditLogs().stream().map(ManagedOpsController::auditLogMap).toList());
        return noStoreOk(body);
    }

    private ResponseEntity<Map<String, Object>> noStoreOk(Map<String, Object> body) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .header("Content-Security-Policy", API_CSP)
                .header("X-Content-Type-Options", "nosniff")
                .header("Referrer-Policy", "no-referrer")
                .header("X-Frame-Options", "DENY")
                .header(HttpHeaders.PRAGMA, "no-cache")
                .body(body);
    }

    private Map<String, Object> replicaRuntimeMap() {
        MemoryUsage heap = ManagementFactory.getMemoryMXBean().getHeapMemoryUsage();
        String version = getClass().getPackage().getImplementationVersion();
        Map<String, Object> replica = new LinkedHashMap<>();
        replica.put("serverVersion", version == null ? "dev" : version);
        replica.put("uptimeMs", ManagementFactory.getRuntimeMXBean().getUptime());
        replica.put("heapUsedBytes", heap.getUsed());
        replica.put("heapMaxBytes", heap.getMax());
        replica.put("availableProcessors", Runtime.getRuntime().availableProcessors());
        replica.put("localSubscribedSseSessions", eventHub.subscribedSessions().size());
        replica.put("harnessEnabled", properties.getHarness().isEnabled());
        replica.put("runtimeProvisioner", properties.getRuntimeBroker().getProvisioner());
        replica.put("eventTransportEnabled", properties.getEventTransport().isEnabled());
        replica.put("eventTransportRetryBufferCapacity",
                properties.getEventTransport().getProducerRetryBufferCapacity());
        replica.put("automationMaxSlotsPerTick", properties.getAutomation().getMaxSlotsPerTick());
        return replica;
    }

    private static Map<String, Object> storeSummaryMap(ClusterStoreSummary store) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("activeSessions", store.activeSessions());
        map.put("activeTurns", store.activeTurns());
        map.put("activeRuntimes", store.activeRuntimes());
        map.put("activeAcpConnections", store.activeAcpConnections());
        map.put("drainingHarnesses", store.drainingHarnesses());
        map.put("activeTenantThrottles", store.activeTenantThrottles());
        map.put("recoveryAttentionCount", store.recoveryAttentionCount());
        map.put("pendingOperations", store.pendingOperations());
        map.put("expiredLeaseOperations", store.expiredLeaseOperations());
        map.put("deadLetterDeliveries", store.deadLetterDeliveries());
        return map;
    }

    private static Map<String, Object> micrometerSnapshot(MeterRegistry registry) {
        Map<String, Object> timers = new LinkedHashMap<>();
        Map<String, Object> counters = new LinkedHashMap<>();
        Map<String, Object> gauges = new LinkedHashMap<>();
        if (registry != null) {
            for (String name : TIMER_METRICS) {
                timers.put(name, summarizeTimers(registry.find(name).timers()));
            }
            for (String name : COUNTER_METRICS) {
                counters.put(name, sumCounters(registry.find(name).counters()));
            }
            for (String name : GAUGE_METRICS) {
                gauges.put(name, sumGauges(registry.find(name).gauges()));
            }
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("available", registry != null);
        result.put("timers", timers);
        result.put("counters", counters);
        result.put("gauges", gauges);
        return result;
    }

    private static Map<String, Object> summarizeTimers(Collection<Timer> timers) {
        long count = 0L;
        double totalMs = 0.0;
        double maxMs = 0.0;
        Double p95Ms = null;
        for (Timer timer : timers) {
            count += timer.count();
            totalMs += timer.totalTime(TimeUnit.MILLISECONDS);
            maxMs = Math.max(maxMs, timer.max(TimeUnit.MILLISECONDS));
            for (ValueAtPercentile percentile : timer.takeSnapshot().percentileValues()) {
                if (Math.abs(percentile.percentile() - 0.95) < 0.005) {
                    double value = percentile.value(TimeUnit.MILLISECONDS);
                    p95Ms = p95Ms == null ? value : Math.max(p95Ms, value);
                }
            }
        }
        Map<String, Object> summary = new LinkedHashMap<>();
        summary.put("count", count);
        summary.put("totalMs", totalMs);
        summary.put("meanMs", count == 0L ? 0.0 : totalMs / count);
        summary.put("maxMs", maxMs);
        summary.put("p95Ms", p95Ms);
        return summary;
    }

    private static double sumCounters(Collection<Counter> counters) {
        double total = 0.0;
        for (Counter counter : counters) {
            total += counter.count();
        }
        return total;
    }

    private static double sumGauges(Collection<Gauge> gauges) {
        double total = 0.0;
        for (Gauge gauge : gauges) {
            double value = gauge.value();
            if (Double.isFinite(value)) {
                total += value;
            }
        }
        return total;
    }

    /**
     * The shared operator token authenticates access, not individuals: the optional
     * {@code X-Qwen-Operator-Id} header is a self-asserted attribution label persisted
     * as-is (sanitized) rather than an independently verified identity.
     */
    private static String operatorPrincipal(HttpServletRequest request) {
        String header = request.getHeader(OPERATOR_ID_HEADER);
        if (header != null && !header.isBlank()) {
            String trimmed = header.trim();
            StringBuilder sanitized = new StringBuilder(Math.min(trimmed.length(), 128));
            for (int i = 0; i < trimmed.length() && sanitized.length() < 128; i++) {
                char c = trimmed.charAt(i);
                if (c >= 0x20 && c <= 0x7E) {
                    sanitized.append(c);
                }
            }
            if (!sanitized.isEmpty()) {
                return sanitized.toString();
            }
        }
        String auth = request.getHeader("Authorization");
        if (auth != null && !auth.isBlank()) {
            return "operator:token";
        }
        String remote = request.getRemoteAddr();
        return "operator:loopback:" + (remote == null ? "unknown" : remote);
    }

    private static Map<String, Object> harnessBootMap(HarnessBootSummary item) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("instanceId", item.instanceId());
        map.put("bootId", item.bootId());
        map.put("leaseEpoch", item.leaseEpoch());
        map.put("leaseUntil", item.leaseUntilMs());
        map.put("leaseRemainingSeconds", item.leaseRemainingSeconds());
        map.put("leaseAlive", item.leaseAlive());
        map.put("draining", item.draining());
        map.put("drainReason", item.drainReason());
        map.put("drainUpdatedAt", item.drainUpdatedAtMs());
        map.put("heldSessionCount", item.heldSessionCount());
        map.put("pendingRequestCount", item.pendingRequestCount());
        map.put("deliveredRequestCount", item.deliveredRequestCount());
        map.put("expiredRequestCount", item.expiredRequestCount());
        return map;
    }

    private static Map<String, Object> harnessContractMap(HarnessContractSummary item) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("capabilityDigest", item.capabilityDigest());
        map.put("contractHash", item.contractHash());
        map.put("generation", item.generation());
        map.put("leaseUntil", item.leaseUntilMs());
        map.put("leaseAlive", item.leaseAlive());
        map.put("updatedAt", item.updatedAtMs());
        return map;
    }

    private static Map<String, Object> recoveryBindingMap(RecoveryBindingItem item) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("bindingId", item.bindingId());
        map.put("tenantId", item.tenantId());
        map.put("workspaceId", item.workspaceId());
        map.put("provisionerKind", item.provisionerKind());
        map.put("bindingState", item.bindingState());
        map.put("storageId", item.storageId());
        map.put("runtimeGeneration", item.runtimeGeneration());
        map.put("drainRequested", item.drainRequested());
        map.put("lastHealthAt", item.lastHealthAtMs());
        map.put("lastActiveAt", item.lastActiveAtMs());
        return map;
    }

    private static Map<String, Object> storageFenceMap(RecoveryStorageFenceItem item) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("tenantId", item.tenantId());
        map.put("storageId", item.storageId());
        map.put("storageKind", item.storageKind());
        map.put("mountState", item.mountState());
        map.put("maintenanceId", item.maintenanceId());
        map.put("memberCount", item.memberCount());
        return map;
    }

    private static Map<String, Object> cleanupRetryMap(RecoveryCleanupRetryItem item) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("tenantId", item.tenantId());
        map.put("sessionId", item.sessionId());
        map.put("ownerRef", item.ownerRef());
        map.put("failureCount", item.failureCount());
        map.put("claimLeaseUntil", item.claimLeaseUntilMs());
        map.put("updatedAt", item.updatedAtMs());
        return map;
    }

    private static Map<String, Object> tenantTopMap(TenantTopEntry item) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("tenantId", item.tenantId());
        map.put("activeTurns", item.activeTurns());
        map.put("activeRuntimes", item.activeRuntimes());
        map.put("activeStreams", item.activeStreams());
        map.put("outputCaptureBytes", item.outputCaptureBytes());
        map.put("dispatchRetries15m", item.dispatchRetries15m());
        map.put("throttled", item.throttled());
        map.put("throttleMaxActiveTurns", item.throttleMaxActiveTurns());
        map.put("throttleExpiresAt", item.throttleExpiresAtMs());
        return map;
    }

    private static Map<String, Object> auditLogMap(OpsAuditRecord item) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("auditId", item.auditId());
        map.put("operatorPrincipal", item.operatorPrincipal());
        map.put("actionKind", item.actionKind());
        map.put("targetScope", item.targetScope());
        map.put("targetId", item.targetId());
        map.put("reason", item.reason());
        map.put("outcome", item.outcome());
        map.put("createdAt", item.createdAtMs());
        return map;
    }

    public record DrainRequest(Boolean draining, String reason, String idempotencyKey) {
    }

    public record ThrottleRequest(Integer maxActiveTurns, Long expiresAt, String reason,
            String idempotencyKey) {
    }
}
