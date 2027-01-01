package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsAuditPort;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.ClusterStoreSummary;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessDrainCommand;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessDrainResult;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessFleetSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.OpsAuditRecord;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.QueuesSummarySnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RecoveryInboxSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RuntimeWorkSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantThrottleCommand;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantThrottleResult;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantTopEntry;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantTopSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsQueryPort;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import java.time.Clock;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Control-plane service for internal platform fleet operations (/internal/managed-ops/v1/*).
 * Enforces input bounds, idempotency digests, immutable audit recording, and a bounded
 * short-TTL in-process cache for cross-tenant Top-N queries.
 */
@Service
public class ManagedOpsService {
    public static final Duration DEFAULT_TOP_TENANTS_CACHE_TTL = Duration.ofSeconds(12);
    private static final int DEFAULT_TOP_LIMIT = 20;
    private static final int DEFAULT_INBOX_LIMIT = 50;
    private static final int MAX_LIMIT = 100;
    private static final int RECENT_AUDIT_LIMIT = 20;
    private static final int MAX_THROTTLE_TURNS = 100_000;
    private static final int MAX_CACHE_ENTRIES = 64;
    private static final Set<String> ALLOWED_SORT_BY =
            Set.of("turns", "runtimes", "streams", "storage", "retries");

    private final ManagedOpsQueryPort queryPort;
    private final ManagedOpsAuditPort auditPort;
    private final RequestDigests digests = new RequestDigests();
    private final Clock clock;
    private final long topTenantsCacheTtlMs;
    private final Map<TopTenantsCacheKey, CachedTopTenants> topTenantsCache =
            new ConcurrentHashMap<>();

    @Autowired
    public ManagedOpsService(ManagedOpsQueryPort queryPort, ManagedOpsAuditPort auditPort) {
        this(queryPort, auditPort, Clock.systemUTC(), DEFAULT_TOP_TENANTS_CACHE_TTL);
    }

    public ManagedOpsService(ManagedOpsQueryPort queryPort, ManagedOpsAuditPort auditPort,
            Clock clock, Duration topTenantsCacheTtl) {
        this.queryPort = Objects.requireNonNull(queryPort, "queryPort");
        this.auditPort = Objects.requireNonNull(auditPort, "auditPort");
        this.clock = Objects.requireNonNull(clock, "clock");
        Objects.requireNonNull(topTenantsCacheTtl, "topTenantsCacheTtl");
        if (topTenantsCacheTtl.isNegative()) {
            throw new IllegalArgumentException("topTenantsCacheTtl must not be negative");
        }
        this.topTenantsCacheTtlMs = topTenantsCacheTtl.toMillis();
    }

    public ClusterStoreSummary getClusterStoreSummary() {
        return queryPort.queryClusterStoreSummary();
    }

    public HarnessFleetSnapshot getHarnessFleet() {
        return queryPort.queryHarnessFleet();
    }

    public HarnessDrainResult drainHarness(String instanceId, Boolean draining,
            String reason, String idempotencyKey, String operatorPrincipal) {
        String normalizedInstanceId = requireText(instanceId, "instanceId", 128);
        if (draining == null) {
            throw badRequest("draining is required.");
        }
        String normalizedReason = requireText(reason, "reason", 512);
        String normalizedKey = requireText(idempotencyKey, "idempotencyKey", 128);
        String normalizedPrincipal = requireText(operatorPrincipal, "operatorPrincipal", 128);
        Map<String, Object> digestInput = new LinkedHashMap<>();
        digestInput.put("instanceId", normalizedInstanceId);
        digestInput.put("draining", draining);
        digestInput.put("reason", normalizedReason);
        String requestDigest = digests.digest(digestInput);
        return auditPort.recordHarnessDrain(new HarnessDrainCommand(
                normalizedInstanceId,
                draining,
                normalizedReason,
                normalizedKey,
                normalizedPrincipal,
                requestDigest));
    }

    public RecoveryInboxSnapshot getRecoveryInbox(String cursor, Integer limit) {
        int boundedLimit = resolveLimit(limit, DEFAULT_INBOX_LIMIT);
        String normalizedCursor = normalizeOptionalCursor(cursor);
        return queryPort.queryRecoveryInbox(normalizedCursor, boundedLimit);
    }

    public TenantTopSnapshot getTopTenants(String sortBy, Integer limit) {
        String normalizedSort = resolveSortBy(sortBy);
        int boundedLimit = resolveLimit(limit, DEFAULT_TOP_LIMIT);
        long now = clock.millis();
        TopTenantsCacheKey key = new TopTenantsCacheKey(normalizedSort, boundedLimit);
        CachedTopTenants cached = topTenantsCache.get(key);
        if (cached != null && now - cached.cachedAtMs() < topTenantsCacheTtlMs) {
            return new TenantTopSnapshot(
                    cached.cachedAtMs(), normalizedSort, boundedLimit, true, cached.items());
        }
        List<TenantTopEntry> fresh = queryPort.queryTopTenants(normalizedSort, boundedLimit);
        if (topTenantsCacheTtlMs > 0) {
            if (topTenantsCache.size() >= MAX_CACHE_ENTRIES) {
                topTenantsCache.entrySet().removeIf(
                        entry -> now - entry.getValue().cachedAtMs() >= topTenantsCacheTtlMs);
                if (topTenantsCache.size() >= MAX_CACHE_ENTRIES) {
                    topTenantsCache.clear();
                }
            }
            topTenantsCache.put(key, new CachedTopTenants(now, fresh));
        }
        return new TenantTopSnapshot(now, normalizedSort, boundedLimit, false, fresh);
    }

    public TenantThrottleResult throttleTenant(String tenantId, Integer maxActiveTurns,
            Long expiresAtMs, String reason, String idempotencyKey, String operatorPrincipal) {
        String normalizedTenantId = requireText(tenantId, "tenantId", 36);
        String normalizedReason = requireText(reason, "reason", 512);
        String normalizedKey = requireText(idempotencyKey, "idempotencyKey", 128);
        String normalizedPrincipal = requireText(operatorPrincipal, "operatorPrincipal", 128);
        if (maxActiveTurns == null) {
            if (expiresAtMs != null) {
                throw badRequest("expiresAt must be null when lifting a tenant throttle.");
            }
        } else {
            if (maxActiveTurns < 0 || maxActiveTurns > MAX_THROTTLE_TURNS) {
                throw badRequest("maxActiveTurns must be between 0 and " + MAX_THROTTLE_TURNS + ".");
            }
            if (expiresAtMs != null && expiresAtMs <= 0L) {
                throw badRequest("expiresAt must be a positive epoch timestamp in milliseconds.");
            }
        }
        Map<String, Object> digestInput = new LinkedHashMap<>();
        digestInput.put("tenantId", normalizedTenantId);
        digestInput.put("maxActiveTurns", maxActiveTurns);
        digestInput.put("expiresAt", expiresAtMs);
        digestInput.put("reason", normalizedReason);
        String requestDigest = digests.digest(digestInput);
        TenantThrottleResult result = auditPort.recordTenantThrottle(new TenantThrottleCommand(
                normalizedTenantId,
                maxActiveTurns,
                expiresAtMs,
                normalizedReason,
                normalizedKey,
                normalizedPrincipal,
                requestDigest));
        if (!result.replayed()) {
            topTenantsCache.clear();
        }
        return result;
    }

    public RuntimeWorkSnapshot getRuntimeWork(String provisionRequestId) {
        RuntimeWorkSnapshot work = queryPort.queryRuntimeWork(
                requireText(provisionRequestId, "provisionRequestId", 160));
        if (work == null) {
            // Zero would read as "safe to delete".
            throw new ManagedAgentException(404, "runtime_not_found", "No Runtime has this provisionRequestId.");
        }
        return work;
    }

    public QueuesSummarySnapshot getQueuesSummary() {
        QueuesSummarySnapshot raw = queryPort.queryQueuesSummary();
        List<OpsAuditRecord> recentAudit = auditPort.listRecentAuditLogs(RECENT_AUDIT_LIMIT);
        return new QueuesSummarySnapshot(
                raw.capturedAtMs(),
                raw.operationsByState(),
                raw.pendingOperationsByKind(),
                raw.pendingOperations(),
                raw.expiredLeaseOperations(),
                raw.activeSchedules(),
                raw.pausedSchedules(),
                raw.blockedSchedules(),
                raw.dueSchedules(),
                raw.failedScheduleOccurrences24h(),
                raw.pendingDeliveries(),
                raw.deadLetterDeliveries(),
                raw.deadLetterDeliveriesByKind(),
                raw.journalPackLagSessions(),
                raw.maxJournalPackLagRevisions(),
                recentAudit);
    }

    private static String resolveSortBy(String sortBy) {
        if (sortBy == null || sortBy.isBlank()) {
            return "turns";
        }
        String normalized = sortBy.trim().toLowerCase(Locale.ROOT);
        if (!ALLOWED_SORT_BY.contains(normalized)) {
            throw badRequest("Unsupported sortBy: " + sortBy
                    + ". Expected one of: turns, runtimes, streams, storage, retries.");
        }
        return normalized;
    }

    private static int resolveLimit(Integer limit, int defaultLimit) {
        if (limit == null) {
            return defaultLimit;
        }
        if (limit < 1 || limit > MAX_LIMIT) {
            throw badRequest("limit must be between 1 and " + MAX_LIMIT + ".");
        }
        return limit;
    }

    private static String normalizeOptionalCursor(String cursor) {
        if (cursor == null || cursor.isBlank()) {
            return null;
        }
        String trimmed = cursor.trim();
        if (trimmed.length() > 128) {
            throw badRequest("cursor exceeds maximum length of 128.");
        }
        return trimmed;
    }

    private static String requireText(String value, String field, int maxLength) {
        if (value == null || value.isBlank()) {
            throw badRequest(field + " is required.");
        }
        String trimmed = value.trim();
        if (trimmed.length() > maxLength) {
            throw badRequest(field + " exceeds maximum length of " + maxLength + ".");
        }
        return trimmed;
    }

    private static ManagedAgentException badRequest(String message) {
        return new ManagedAgentException(400, "invalid_request", message);
    }

    private record TopTenantsCacheKey(String sortBy, int limit) {
    }

    private record CachedTopTenants(long cachedAtMs, List<TenantTopEntry> items) {
    }
}
