package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.AttentionCounts;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.AutomationStatusEntry;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.ChannelDeliveryRetryResult;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.ChannelStatusEntry;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.ClientFilesStatusEntry;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.ControlPlaneOverview;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.IncidentItem;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.IncidentPage;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.QuotaDimension;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.QuotaSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.SessionCounts;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.SessionStatusPage;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.SessionStatusRow;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.StatusSummary;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.WorkspaceStatusEntry;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ManagedStatusService;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;

/**
 * Surface A tenant-facing status aggregation and bounded triage endpoints.
 * Projects closed domain records into explicit wire maps with zero physical
 * infrastructure leakage (no PID, endpoint, bindingId, bootId, host paths, or raw stacks).
 */
@RestController
@RequestMapping("/api/agent/web-shell/v1/status")
public class ManagedStatusController {
    private static final int MAX_BATCH_RETRY_DELIVERY_IDS = 50;
    private static final int MAX_IDEMPOTENCY_KEY_LENGTH = 128;
    private final ManagedStatusService statusService;

    public ManagedStatusController(ManagedStatusService statusService) {
        this.statusService = statusService;
    }

    public record StatusSummaryRequest(String workspaceId) {
    }

    public record StatusSessionsQueryRequest(
            String workspaceId,
            String state,
            String filter,
            String cursor,
            Integer limit) {
    }

    public record StatusIncidentsQueryRequest(
            String workspaceId,
            String kind,
            String cursor,
            Integer limit) {
    }

    public record ChannelDeliveryRetryRequest(
            String channelId,
            String deliveryId,
            List<String> deliveryIds,
            String idempotencyKey) {
    }

    @PostMapping("/summary")
    public ResponseEntity<Map<String, Object>> summary(
            TenantContext tenant,
            @RequestBody(required = false) StatusSummaryRequest request,
            HttpServletResponse response) {
        response.setHeader(HttpHeaders.CACHE_CONTROL, "no-store");
        String workspaceId = request == null ? null : request.workspaceId();
        StatusSummary summary = statusService.summary(tenant, workspaceId);
        return okNoStore(projectSummary(summary));
    }

    @PostMapping("/sessions/query")
    public ResponseEntity<Map<String, Object>> querySessions(
            TenantContext tenant,
            @RequestBody(required = false) StatusSessionsQueryRequest request,
            HttpServletResponse response) {
        response.setHeader(HttpHeaders.CACHE_CONTROL, "no-store");
        String stateFilter = request == null
                ? null
                : (request.state() != null && !request.state().isBlank()
                        ? request.state()
                        : request.filter());
        SessionStatusPage page = statusService.querySessions(
                tenant,
                request == null ? null : request.workspaceId(),
                stateFilter,
                request == null ? null : request.cursor(),
                request == null ? null : request.limit());
        return okNoStore(projectSessionPage(page));
    }

    @PostMapping("/incidents/query")
    public ResponseEntity<Map<String, Object>> queryIncidents(
            TenantContext tenant,
            @RequestBody(required = false) StatusIncidentsQueryRequest request,
            HttpServletResponse response) {
        response.setHeader(HttpHeaders.CACHE_CONTROL, "no-store");
        IncidentPage page = statusService.queryIncidents(
                tenant,
                request == null ? null : request.workspaceId(),
                request == null ? null : request.kind(),
                request == null ? null : request.cursor(),
                request == null ? null : request.limit());
        return okNoStore(projectIncidentPage(page));
    }

    @PostMapping("/channel-deliveries/retry")
    public ResponseEntity<Map<String, Object>> retryChannelDelivery(
            TenantContext tenant,
            @RequestBody(required = false) ChannelDeliveryRetryRequest request,
            HttpServletResponse response) {
        response.setHeader(HttpHeaders.CACHE_CONTROL, "no-store");
        if (request != null
                && (request.deliveryId() == null || request.deliveryId().isBlank())) {
            boolean explicitBatch = request.deliveryIds() != null;
            List<String> targetIds;
            if (explicitBatch) {
                if (request.deliveryIds().size() > MAX_BATCH_RETRY_DELIVERY_IDS) {
                    throw new ManagedAgentException(
                            400,
                            "invalid_request",
                            "deliveryIds exceeds maximum batch size of " + MAX_BATCH_RETRY_DELIVERY_IDS + ".");
                }
                LinkedHashSet<String> deduped = new LinkedHashSet<>();
                for (String rawId : request.deliveryIds()) {
                    if (rawId != null && !rawId.isBlank()) {
                        deduped.add(rawId.trim());
                    }
                }
                if (deduped.isEmpty()) {
                    throw new ManagedAgentException(
                            400, "invalid_request", "deliveryIds must contain at least one non-blank delivery ID.");
                }
                targetIds = new ArrayList<>(deduped);
            } else {
                targetIds = statusService.listRetryableDeliveryIds(tenant, request.channelId());
            }
            if (targetIds.isEmpty()) {
                Map<String, Object> empty = new LinkedHashMap<>();
                empty.put("channelId", request.channelId());
                empty.put("acceptedCount", 0);
                empty.put("skippedCount", 0);
                empty.put("replayed", false);
                return okNoStore(empty);
            }
            int accepted = 0;
            int skipped = 0;
            boolean allReplayed = true;
            ChannelDeliveryRetryResult last = null;
            int idx = 0;
            for (String deliveryId : targetIds) {
                String perItemKey = perItemRetryKey(
                        request.idempotencyKey(), idx, targetIds.size());
                idx++;
                try {
                    ChannelDeliveryRetryResult res = statusService.retryChannelDelivery(
                            tenant, request.channelId(), deliveryId, perItemKey);
                    last = res;
                    accepted++;
                    if (!res.replayed()) {
                        allReplayed = false;
                    }
                } catch (ManagedAgentException ex) {
                    if ("delivery_not_retryable".equals(ex.getCode())
                            && (explicitBatch || targetIds.size() > 1)) {
                        skipped++;
                    } else {
                        throw ex;
                    }
                }
            }
            Map<String, Object> body = last == null
                    ? new LinkedHashMap<>()
                    : projectRetryResult(last);
            if (last == null && request.channelId() != null) {
                body.put("channelId", request.channelId());
            }
            body.put("acceptedCount", accepted);
            body.put("skippedCount", skipped);
            body.put("replayed", allReplayed && accepted > 0);
            return okNoStore(body);
        }
        ChannelDeliveryRetryResult result = statusService.retryChannelDelivery(
                tenant,
                request == null ? null : request.channelId(),
                request == null ? null : request.deliveryId(),
                request == null ? null : request.idempotencyKey());
        Map<String, Object> body = projectRetryResult(result);
        body.put("acceptedCount", 1);
        body.put("skippedCount", 0);
        return okNoStore(body);
    }

    private static ResponseEntity<Map<String, Object>> okNoStore(Map<String, Object> body) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(body);
    }

    private static String perItemRetryKey(String baseKey, int index, int total) {
        if (baseKey == null || total == 1) {
            return baseKey;
        }
        String suffix = ":" + index;
        if (baseKey.length() > MAX_IDEMPOTENCY_KEY_LENGTH
                || baseKey.length() + suffix.length() <= MAX_IDEMPOTENCY_KEY_LENGTH) {
            return baseKey + suffix;
        }
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(baseKey.getBytes(StandardCharsets.UTF_8));
            return "r:" + HexFormat.of().formatHex(digest) + suffix;
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException("SHA-256 unavailable", ex);
        }
    }

    private static Map<String, Object> projectSummary(StatusSummary summary) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("tenantId", summary.tenantId());
        map.put("actorId", summary.actorId());
        map.put("generatedAt", summary.generatedAt());
        map.put("controlPlane", projectControlPlane(summary.controlPlane()));
        map.put("quota", projectQuota(summary.quota()));
        map.put("attention", projectAttention(summary.attention()));
        map.put("sessions", projectSessionCounts(summary.sessions()));
        map.put("workspaces", summary.workspaces().stream()
                .map(ManagedStatusController::projectWorkspace)
                .toList());
        map.put("channels", summary.channels().stream()
                .map(ManagedStatusController::projectChannel)
                .toList());
        map.put("automations", summary.automations().stream()
                .map(ManagedStatusController::projectAutomation)
                .toList());
        map.put("clientFiles", summary.clientFiles().stream()
                .map(ManagedStatusController::projectClientFiles)
                .toList());
        return map;
    }

    private static Map<String, Object> projectControlPlane(ControlPlaneOverview cp) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("status", cp.status());
        map.put("serverVersion", cp.serverVersion());
        map.put("contractGeneration", cp.contractGeneration());
        return map;
    }

    private static Map<String, Object> projectQuota(QuotaSnapshot quota) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("activeSessions", projectQuotaDimension(quota.activeSessions()));
        map.put("concurrentTurns", projectQuotaDimension(quota.concurrentTurns()));
        map.put("workspaces", projectQuotaDimension(quota.workspaces()));
        map.put("storageBytes", projectQuotaDimension(quota.storageBytes()));
        return map;
    }

    private static Map<String, Object> projectQuotaDimension(QuotaDimension dim) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("used", dim.used());
        map.put("limit", dim.limit());
        map.put("state", dim.state());
        return map;
    }

    private static Map<String, Object> projectAttention(AttentionCounts attention) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("pendingApprovals", attention.pendingApprovals());
        map.put("queuedMessages", attention.queuedMessages());
        map.put("recoveryBlocked", attention.recoveryBlocked());
        map.put("failedDeliveries", attention.failedDeliveries());
        map.put("failedSchedules", attention.failedSchedules());
        return map;
    }

    private static Map<String, Object> projectSessionCounts(SessionCounts counts) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("total", counts.total());
        map.put("active", counts.active());
        map.put("runningTurns", counts.runningTurns());
        map.put("idle", counts.idle());
        map.put("attentionRequired", counts.attentionRequired());
        return map;
    }

    private static Map<String, Object> projectWorkspace(WorkspaceStatusEntry entry) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("workspaceId", entry.workspaceId());
        map.put("displayName", entry.displayName());
        map.put("role", entry.role());
        map.put("storageKind", entry.storageKind());
        map.put("runtimeState", entry.runtimeState());
        map.put("activeSessions", entry.activeSessions());
        map.put("runningTurns", entry.runningTurns());
        map.put("queuedMessages", entry.queuedMessages());
        map.put("pendingApprovals", entry.pendingApprovals());
        map.put("failedDeliveries", entry.failedDeliveries());
        map.put("failedSchedules", entry.failedSchedules());
        if (entry.lastActiveAt() != null) {
            map.put("lastActiveAt", entry.lastActiveAt());
        }
        if (entry.recoverySessionId() != null) {
            map.put("recoverySessionId", entry.recoverySessionId());
        }
        if (entry.recoveryTurnId() != null) {
            map.put("recoveryTurnId", entry.recoveryTurnId());
        }
        return map;
    }

    private static Map<String, Object> projectChannel(ChannelStatusEntry entry) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("channelId", entry.channelId());
        map.put("platform", entry.platform());
        map.put("workspaceId", entry.workspaceId());
        map.put("state", entry.state());
        map.put("pendingDeliveries", entry.pendingDeliveries());
        map.put("failedDeliveries", entry.failedDeliveries());
        map.put("updatedAt", entry.updatedAt());
        return map;
    }

    private static Map<String, Object> projectAutomation(AutomationStatusEntry entry) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("scheduleId", entry.scheduleId());
        map.put("workspaceId", entry.workspaceId());
        map.put("sessionId", entry.sessionId());
        map.put("state", entry.state());
        map.put("enabled", entry.enabled());
        map.put("lastOutcome", entry.lastOutcome());
        map.put("recentFailures", entry.recentFailures());
        map.put("updatedAt", entry.updatedAt());
        return map;
    }

    private static Map<String, Object> projectClientFiles(ClientFilesStatusEntry entry) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("sessionId", entry.sessionId());
        map.put("workspaceId", entry.workspaceId());
        map.put("connected", entry.connected());
        map.put("expiresAt", entry.expiresAt());
        return map;
    }

    private static Map<String, Object> projectSessionPage(SessionStatusPage page) {
        List<Map<String, Object>> items = page.items().stream()
                .map(ManagedStatusController::projectSessionRow)
                .toList();
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("items", items);
        if (page.nextCursor() != null) {
            map.put("nextCursor", page.nextCursor());
        }
        map.put("hasMore", page.hasMore());
        return map;
    }

    private static Map<String, Object> projectSessionRow(SessionStatusRow row) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("sessionId", row.sessionId());
        map.put("workspaceId", row.workspaceId());
        map.put("role", row.role());
        if (row.title() != null) {
            map.put("title", row.title());
        }
        map.put("status", row.status());
        if (row.activeTurnId() != null) {
            map.put("activeTurnId", row.activeTurnId());
        }
        if (row.activeTurnStatus() != null) {
            map.put("activeTurnStatus", row.activeTurnStatus());
        }
        map.put("retryCount", row.retryCount());
        map.put("queuedMessages", row.queuedMessages());
        map.put("queuePaused", row.queuePaused());
        map.put("pendingApprovals", row.pendingApprovals());
        map.put("recoveryBlocked", row.recoveryBlocked());
        map.put("ownerOnly", row.ownerOnly());
        map.put("ownedByCaller", row.ownedByCaller());
        if (row.lastActiveAt() != null) {
            map.put("lastActiveAt", row.lastActiveAt());
        }
        map.put("updatedAt", row.updatedAt());
        return map;
    }

    private static Map<String, Object> projectIncidentPage(IncidentPage page) {
        List<Map<String, Object>> items = page.items().stream()
                .map(ManagedStatusController::projectIncidentItem)
                .toList();
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("items", items);
        if (page.nextCursor() != null) {
            map.put("nextCursor", page.nextCursor());
        }
        map.put("hasMore", page.hasMore());
        return map;
    }

    private static Map<String, Object> projectIncidentItem(IncidentItem item) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("incidentId", item.incidentId());
        map.put("kind", item.kind());
        map.put("severity", item.severity());
        if (item.workspaceId() != null) {
            map.put("workspaceId", item.workspaceId());
        }
        if (item.sessionId() != null) {
            map.put("sessionId", item.sessionId());
        }
        if (item.resourceId() != null) {
            map.put("resourceId", item.resourceId());
        }
        if (item.channelId() != null) {
            map.put("channelId", item.channelId());
        }
        if (item.deliveryId() != null) {
            map.put("deliveryId", item.deliveryId());
        }
        if (item.scheduleId() != null) {
            map.put("scheduleId", item.scheduleId());
        }
        map.put("state", item.state());
        map.put("summaryCode", item.summaryCode());
        map.put("retryable", item.retryable());
        map.put("occurredAt", item.occurredAt());
        return map;
    }

    private static Map<String, Object> projectRetryResult(ChannelDeliveryRetryResult result) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("channelId", result.channelId());
        map.put("deliveryId", result.deliveryId());
        map.put("resentDeliveryId", result.resentDeliveryId());
        map.put("state", result.state());
        map.put("replayed", result.replayed());
        return map;
    }
}
