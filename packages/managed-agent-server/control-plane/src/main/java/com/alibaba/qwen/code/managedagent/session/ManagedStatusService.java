package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.channel.ManagedChannelService;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ResendResponse;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.AttentionCounts;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.AutomationStatusEntry;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.ChannelDeliveryBatchRetryResult;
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
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.TenantQuota;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.WorkspaceStatusEntry;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.AutomationSummaryRow;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.ChannelDeliveryIncidentRow;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.ChannelDeliveryRow;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.ChannelSummaryRow;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.ChannelTargetRow;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.ClientFilesBindingRow;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.DeliveryRetryReceipt;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.ReadableWorkspaceRow;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.ScheduleIncidentRow;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.SessionRowData;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.TenantUsageSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.WorkspaceRuntimeRow;
import com.alibaba.qwen.code.managedagent.contracts.status.TenantQuotaStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.annotation.JsonAlias;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * Control-plane service for Surface A tenant status aggregation and bounded triage actions.
 * Enforces tenant isolation, workspace RBAC (READER/OPERATOR/OWNER), owner-only privacy,
 * and zero runtime probing/waking of IDLE workspaces.
 */
@Service
public class ManagedStatusService {
    private static final int DEFAULT_PAGE_LIMIT = 50;
    private static final int MAX_PAGE_LIMIT = 100;
    private static final int MAX_INCIDENT_SCAN = 500;
    private static final int MAX_IDEMPOTENCY_KEY_LENGTH = 128;
    private static final long FAILURE_WINDOW_MS = Duration.ofHours(24).toMillis();
    private static final double NEAR_LIMIT_RATIO = 0.80d;
    private static final Set<String> RETRYABLE_DELIVERY_STATES = Set.of(
            "rejected", "unknown");
    private static final Set<String> ACTIVE_TURN_STATES = Set.of(
            "ACCEPTED", "RUNNING", "CANCELLING");
    private static final Set<String> ALLOWED_SESSION_FILTERS = Set.of(
            "all", "active", "running", "idle", "attention",
            "approval", "recovery", "retry", "queued");
    private static final Set<String> ALLOWED_INCIDENT_KINDS = Set.of(
            "all",
            "pending_approval",
            "recovery_blocked",
            "failed_delivery",
            "failed_schedule",
            "degraded_workspace");

    private final StatusQueryStore queryStore;
    private final TenantQuotaStore quotaStore;
    private final ManagedAgentSettings settings;
    private static final ObjectMapper OBJECT_MAPPER = new ObjectMapper()
            .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);

    static {
        OBJECT_MAPPER.addMixIn(ChannelDeliveryRetryResult.class, RetryResultMixin.class);
        OBJECT_MAPPER.addMixIn(ChannelDeliveryBatchRetryResult.class, BatchRetryResultMixin.class);
        OBJECT_MAPPER.addMixIn(BatchRetryStored.class, BatchRetryStoredMixin.class);
    }

    abstract static class RetryResultMixin {
        @JsonAlias("channel_id")
        abstract String channelId();

        @JsonAlias("delivery_id")
        abstract String deliveryId();

        @JsonAlias("resent_delivery_id")
        abstract String resentDeliveryId();
    }

    abstract static class BatchRetryResultMixin {
        @JsonAlias("channel_id")
        abstract String channelId();

        @JsonAlias("delivery_id")
        abstract String deliveryId();

        @JsonAlias("resent_delivery_id")
        abstract String resentDeliveryId();

        @JsonAlias("accepted_count")
        abstract int acceptedCount();

        @JsonAlias("skipped_count")
        abstract int skippedCount();
    }

    abstract static class BatchRetryStoredMixin {
        @JsonAlias("target_delivery_ids")
        abstract List<String> targetDeliveryIds();
    }

    private final ObjectProvider<ManagedChannelService> channelServiceProvider;
    private final Clock clock;
    private volatile com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsAuditPort opsAuditPort;

    @org.springframework.beans.factory.annotation.Autowired(required = false)
    public void configureOpsAuditPort(
            com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsAuditPort opsAuditPort) {
        this.opsAuditPort = opsAuditPort;
    }

    public ManagedStatusService(
            StatusQueryStore queryStore,
            TenantQuotaStore quotaStore,
            ManagedAgentSettings settings,
            ObjectProvider<ManagedChannelService> channelServiceProvider) {
        this.queryStore = queryStore;
        this.quotaStore = quotaStore;
        this.settings = settings;
        this.channelServiceProvider = channelServiceProvider;
        this.clock = Clock.systemUTC();
    }

    public StatusSummary summary(TenantContext tenant, String workspaceId) {
        String actorId = requireActor(tenant);
        long now = clock.millis();
        long failureWindowStart = Math.max(0L, now - FAILURE_WINDOW_MS);
        String filter = normalizeOptional(workspaceId);
        List<ReadableWorkspaceRow> readable = resolveReadableWorkspaces(
                tenant.tenantId(), actorId, filter);
        List<String> workspaceIds = readable.stream()
                .map(ReadableWorkspaceRow::workspaceId)
                .toList();

        Map<String, WorkspaceRuntimeRow> runtimeRows = queryStore.latestRuntimeStates(
                tenant.tenantId(), workspaceIds);
        List<SessionRowData> sessions = queryStore.listVisibleSessions(
                tenant.tenantId(), actorId, workspaceIds);
        List<ChannelSummaryRow> channels = queryStore.listChannelSummaries(
                tenant.tenantId(), actorId, workspaceIds);
        List<AutomationSummaryRow> automations = queryStore.listAutomationSummaries(
                tenant.tenantId(), actorId, workspaceIds, failureWindowStart);
        List<ClientFilesBindingRow> clientFiles = queryStore.listActiveClientFilesBindings(
                tenant.tenantId(), actorId, workspaceIds, now);

        TenantQuota quota = quotaStore.getOrDefault(tenant.tenantId());
        TenantUsageSnapshot usage = queryStore.measureVisibleUsage(
                tenant.tenantId(), actorId, workspaceIds);
        int effectiveTurnLimit = quota.maxConcurrentTurns();
        var audit = this.opsAuditPort;
        if (audit != null) {
            var throttleCap = audit.findActiveTenantThrottleCap(tenant.tenantId());
            if (throttleCap.isPresent()) {
                effectiveTurnLimit = Math.min(effectiveTurnLimit, throttleCap.get());
            }
        }
        QuotaSnapshot quotaSnapshot = new QuotaSnapshot(
                quotaDimension(usage.activeSessions(), quota.maxActiveSessions()),
                quotaDimension(usage.concurrentTurns(), effectiveTurnLimit),
                quotaDimension(usage.workspaces(), quota.maxWorkspaces()),
                quotaDimension(usage.storageBytes(), quota.maxStorageBytes()));

        Map<String, WorkspaceAccumulator> accMap = new LinkedHashMap<>();
        for (ReadableWorkspaceRow ws : readable) {
            accMap.put(ws.workspaceId(), new WorkspaceAccumulator());
        }

        int activeSessionCount = 0;
        int runningTurnCount = 0;
        int idleSessionCount = 0;
        int attentionSessionCount = 0;
        int totalPendingApprovals = 0;
        int totalQueuedMessages = 0;
        int totalRecoveryBlocked = 0;

        for (SessionRowData s : sessions) {
            WorkspaceAccumulator acc = accMap.get(s.workspaceId());
            boolean isActive = "ACTIVE".equalsIgnoreCase(s.status());
            boolean isRunning = isRunningTurn(s);
            boolean isBlocked = isRecoveryBlocked(s);
            boolean needsAttention = s.pendingApprovals() > 0 || isBlocked;

            if (isActive) {
                activeSessionCount++;
                if (acc != null) {
                    acc.activeSessions++;
                }
            }
            if (isRunning) {
                runningTurnCount++;
                if (acc != null) {
                    acc.runningTurns++;
                }
            } else if (isActive) {
                idleSessionCount++;
            }
            if (needsAttention) {
                attentionSessionCount++;
            }
            totalPendingApprovals += s.pendingApprovals();
            totalQueuedMessages += s.queuedMessages();
            if (isBlocked) {
                totalRecoveryBlocked++;
                if (acc != null && acc.recoverySessionId == null && s.activeTurnId() != null) {
                    acc.recoverySessionId = s.sessionId();
                    acc.recoveryTurnId = s.activeTurnId();
                }
            }
            if (acc != null) {
                acc.pendingApprovals += s.pendingApprovals();
                acc.queuedMessages += s.queuedMessages();
                if (acc.lastActiveAt == null || s.updatedAt() > acc.lastActiveAt) {
                    acc.lastActiveAt = s.updatedAt();
                }
            }
        }

        int totalFailedDeliveries = 0;
        List<ChannelStatusEntry> channelEntries = new ArrayList<>(channels.size());
        for (ChannelSummaryRow c : channels) {
            totalFailedDeliveries += c.failedDeliveries();
            WorkspaceAccumulator acc = accMap.get(c.workspaceId());
            if (acc != null) {
                acc.failedDeliveries += c.failedDeliveries();
            }
            channelEntries.add(new ChannelStatusEntry(
                    c.channelId(),
                    c.platform(),
                    c.workspaceId(),
                    safeState(c.state(), "unknown"),
                    c.pendingDeliveries(),
                    c.failedDeliveries(),
                    c.updatedAt()));
        }

        int totalFailedSchedules = 0;
        List<AutomationStatusEntry> automationEntries = new ArrayList<>(automations.size());
        for (AutomationSummaryRow a : automations) {
            totalFailedSchedules += a.recentFailures();
            WorkspaceAccumulator acc = accMap.get(a.workspaceId());
            if (acc != null) {
                acc.failedSchedules += a.recentFailures();
            }
            automationEntries.add(new AutomationStatusEntry(
                    a.scheduleId(),
                    a.workspaceId(),
                    a.sessionId(),
                    safeState(a.state(), "unknown"),
                    a.enabled(),
                    a.blocked(),
                    a.lastOutcome() == null ? "none" : safeState(a.lastOutcome(), "unknown"),
                    a.recentFailures(),
                    a.updatedAt()));
        }

        List<ClientFilesStatusEntry> clientFilesEntries = clientFiles.stream()
                .map(b -> new ClientFilesStatusEntry(
                        b.sessionId(), b.workspaceId(), true, b.expiresAt()))
                .toList();

        boolean anyDegradedWorkspace = false;
        List<WorkspaceStatusEntry> workspaceEntries = new ArrayList<>(readable.size());
        for (ReadableWorkspaceRow ws : readable) {
            WorkspaceRuntimeRow rt = runtimeRows.get(ws.workspaceId());
            String runtimeState = mapRuntimeState(ws.state(), rt == null ? null : rt.bindingState());
            if ("DEGRADED".equals(runtimeState) || "FAILED".equals(runtimeState)) {
                anyDegradedWorkspace = true;
            }
            WorkspaceAccumulator acc = accMap.get(ws.workspaceId());
            Long lastActiveAt = acc.lastActiveAt;
            if (rt != null && rt.lastActiveAt() != null
                    && (lastActiveAt == null || rt.lastActiveAt() > lastActiveAt)) {
                lastActiveAt = rt.lastActiveAt();
            }
            workspaceEntries.add(new WorkspaceStatusEntry(
                    ws.workspaceId(),
                    ws.displayName(),
                    ws.role().name(),
                    ws.storageKind(),
                    ws.storageState(),
                    runtimeState,
                    acc.activeSessions,
                    acc.runningTurns,
                    acc.queuedMessages,
                    acc.pendingApprovals,
                    acc.failedDeliveries,
                    acc.failedSchedules,
                    lastActiveAt,
                    rt == null ? null : rt.lastHealthAt(),
                    acc.recoverySessionId,
                    acc.recoveryTurnId));
        }

        String controlPlaneStatus = (anyDegradedWorkspace
                || totalRecoveryBlocked > 0
                || totalFailedDeliveries > 0
                || totalFailedSchedules > 0)
                ? "degraded" : "healthy";
        ControlPlaneOverview controlPlane = new ControlPlaneOverview(
                controlPlaneStatus,
                resolveServerVersion(),
                queryStore.latestHarnessContractGeneration());

        return new StatusSummary(
                tenant.tenantId(),
                actorId,
                now,
                controlPlane,
                quotaSnapshot,
                new AttentionCounts(
                        totalPendingApprovals,
                        totalQueuedMessages,
                        totalRecoveryBlocked,
                        totalFailedDeliveries,
                        totalFailedSchedules),
                new SessionCounts(
                        sessions.size(),
                        activeSessionCount,
                        runningTurnCount,
                        idleSessionCount,
                        attentionSessionCount),
                List.copyOf(workspaceEntries),
                List.copyOf(channelEntries),
                List.copyOf(automationEntries),
                List.copyOf(clientFilesEntries));
    }

    public SessionStatusPage querySessions(
            TenantContext tenant,
            String workspaceId,
            String stateFilter,
            String cursor,
            Integer requestedLimit) {
        String actorId = requireActor(tenant);
        String filter = normalizeOptional(workspaceId);
        String normalizedState = normalizeFilter(stateFilter, ALLOWED_SESSION_FILTERS, "all");
        int limit = clampLimit(requestedLimit);
        CursorAnchor anchor = decodeCursor(cursor);

        List<ReadableWorkspaceRow> readable = resolveReadableWorkspaces(
                tenant.tenantId(), actorId, filter);
        Map<String, String> roleByWorkspace = new LinkedHashMap<>();
        for (ReadableWorkspaceRow ws : readable) {
            roleByWorkspace.put(ws.workspaceId(), ws.role().name());
        }
        List<String> workspaceIds = readable.stream()
                .map(ReadableWorkspaceRow::workspaceId)
                .toList();
        List<SessionRowData> sessions = queryStore.listVisibleSessions(
                tenant.tenantId(), actorId, workspaceIds);

        List<SessionStatusRow> filtered = new ArrayList<>();
        for (SessionRowData s : sessions) {
            boolean isActive = "ACTIVE".equalsIgnoreCase(s.status());
            boolean isRunning = isRunningTurn(s);
            boolean isBlocked = isRecoveryBlocked(s);
            boolean needsAttention = s.pendingApprovals() > 0 || isBlocked;

            boolean matches = switch (normalizedState) {
                case "all" -> true;
                case "active" -> isActive;
                case "running" -> isRunning;
                case "idle" -> isActive && !isRunning;
                case "attention" -> needsAttention;
                case "approval" -> s.pendingApprovals() > 0;
                case "recovery" -> isBlocked;
                case "retry" -> s.retryCount() > 0
                        || "RETRY_SCHEDULED".equalsIgnoreCase(s.activeTurnStatus())
                        || "RETRYING".equalsIgnoreCase(s.activeTurnStatus());
                case "queued" -> s.queuedMessages() > 0;
                default -> false;
            };
            if (!matches) {
                continue;
            }
            if (anchor != null && !isAfterCursor(s.updatedAt(), s.sessionId(), anchor)) {
                continue;
            }
            filtered.add(new SessionStatusRow(
                    s.sessionId(),
                    s.workspaceId(),
                    roleByWorkspace.getOrDefault(s.workspaceId(), "READER"),
                    s.title(),
                    s.status(),
                    s.activeTurnId(),
                    s.activeTurnStatus(),
                    s.retryCount(),
                    s.queuedMessages(),
                    s.queuePaused(),
                    s.pendingApprovals(),
                    isBlocked,
                    s.ownerOnly(),
                    actorId.equals(s.ownerActorKey()),
                    s.updatedAt(),
                    s.updatedAt()));
        }

        filtered.sort(Comparator.comparingLong(SessionStatusRow::updatedAt).reversed()
                .thenComparing(SessionStatusRow::sessionId));

        boolean hasMore = filtered.size() > limit;
        List<SessionStatusRow> pageItems = hasMore
                ? List.copyOf(filtered.subList(0, limit))
                : List.copyOf(filtered);
        String nextCursor = hasMore && !pageItems.isEmpty()
                ? encodeCursor(
                        pageItems.getLast().updatedAt(),
                        pageItems.getLast().sessionId())
                : null;
        return new SessionStatusPage(pageItems, nextCursor, hasMore);
    }

    public IncidentPage queryIncidents(
            TenantContext tenant,
            String workspaceId,
            String kindFilter,
            String cursor,
            Integer requestedLimit) {
        String actorId = requireActor(tenant);
        long now = clock.millis();
        long failureWindowStart = Math.max(0L, now - FAILURE_WINDOW_MS);
        String filter = normalizeOptional(workspaceId);
        String normalizedKind = normalizeFilter(kindFilter, ALLOWED_INCIDENT_KINDS, "all");
        int limit = clampLimit(requestedLimit);
        CursorAnchor anchor = decodeCursor(cursor);

        List<ReadableWorkspaceRow> readable = resolveReadableWorkspaces(
                tenant.tenantId(), actorId, filter);
        Map<String, WorkspaceAccess> roleByWorkspace = new LinkedHashMap<>();
        List<String> workspaceIds = new ArrayList<>(readable.size());
        for (ReadableWorkspaceRow ws : readable) {
            roleByWorkspace.put(ws.workspaceId(), ws.role());
            workspaceIds.add(ws.workspaceId());
        }

        List<IncidentItem> incidents = new ArrayList<>();
        if ("all".equals(normalizedKind)
                || "pending_approval".equals(normalizedKind)
                || "recovery_blocked".equals(normalizedKind)) {
            List<SessionRowData> sessions = queryStore.listVisibleSessions(
                    tenant.tenantId(), actorId, workspaceIds);
            for (SessionRowData s : sessions) {
                if (("all".equals(normalizedKind) || "pending_approval".equals(normalizedKind))
                        && s.pendingApprovals() > 0) {
                    incidents.add(new IncidentItem(
                            "approval:" + s.sessionId(),
                            "pending_approval",
                            "warning",
                            s.workspaceId(),
                            s.sessionId(),
                            s.sessionId(),
                            null,
                            null,
                            null,
                            "requested",
                            "approval_requested",
                            false,
                            s.updatedAt()));
                }
                if (("all".equals(normalizedKind) || "recovery_blocked".equals(normalizedKind))
                        && isRecoveryBlocked(s)) {
                    incidents.add(new IncidentItem(
                            "recovery:" + s.sessionId(),
                            "recovery_blocked",
                            "error",
                            s.workspaceId(),
                            s.sessionId(),
                            s.sessionId(),
                            null,
                            null,
                            null,
                            "recovery_blocked",
                            "session_recovery_blocked",
                            false,
                            s.updatedAt()));
                }
            }
        }

        if ("all".equals(normalizedKind) || "failed_delivery".equals(normalizedKind)) {
            List<ChannelDeliveryIncidentRow> deliveries = queryStore.listChannelDeliveryIncidents(
                    tenant.tenantId(), actorId, workspaceIds, MAX_INCIDENT_SCAN);
            for (ChannelDeliveryIncidentRow d : deliveries) {
                WorkspaceAccess role = roleByWorkspace.get(d.workspaceId());
                boolean retryable = role != null && role.atLeast(WorkspaceAccess.OPERATOR)
                        && RETRYABLE_DELIVERY_STATES.contains(
                                safeState(d.transportState(), ""));
                String transportState = safeState(d.transportState(), "failed");
                incidents.add(new IncidentItem(
                        "delivery:" + d.channelId() + ":" + d.deliveryId(),
                        "failed_delivery",
                        "error",
                        d.workspaceId(),
                        d.sessionId(),
                        d.deliveryId(),
                        d.channelId(),
                        d.deliveryId(),
                        null,
                        transportState,
                        "delivery_" + transportState,
                        retryable,
                        d.updatedAt()));
            }
        }

        if ("all".equals(normalizedKind) || "failed_schedule".equals(normalizedKind)) {
            List<ScheduleIncidentRow> scheduleIncidents = queryStore.listScheduleIncidents(
                    tenant.tenantId(), actorId, workspaceIds, failureWindowStart, MAX_INCIDENT_SCAN);
            for (ScheduleIncidentRow o : scheduleIncidents) {
                String outcome = safeState(o.outcome(), "failed");
                incidents.add(new IncidentItem(
                        "schedule:" + o.scheduleId() + ":" + o.occurrenceKey(),
                        "failed_schedule",
                        "warning",
                        o.workspaceId(),
                        o.sessionId(),
                        o.scheduleId(),
                        null,
                        null,
                        o.scheduleId(),
                        outcome,
                        "schedule_" + outcome,
                        false,
                        o.updatedAt()));
            }
        }

        if ("all".equals(normalizedKind) || "degraded_workspace".equals(normalizedKind)) {
            Map<String, WorkspaceRuntimeRow> runtimeRows = queryStore.latestRuntimeStates(
                    tenant.tenantId(), workspaceIds);
            for (ReadableWorkspaceRow ws : readable) {
                WorkspaceRuntimeRow rt = runtimeRows.get(ws.workspaceId());
                String runtimeState = mapRuntimeState(
                        ws.state(), rt == null ? null : rt.bindingState());
                if ("DEGRADED".equals(runtimeState) || "FAILED".equals(runtimeState)) {
                    long occurredAt = rt != null && rt.lastActiveAt() != null
                            ? rt.lastActiveAt() : now;
                    incidents.add(new IncidentItem(
                            "workspace:" + ws.workspaceId(),
                            "degraded_workspace",
                            "FAILED".equals(runtimeState) ? "error" : "warning",
                            ws.workspaceId(),
                            null,
                            ws.workspaceId(),
                            null,
                            null,
                            null,
                            runtimeState.toLowerCase(Locale.ROOT),
                            "runtime_" + runtimeState.toLowerCase(Locale.ROOT),
                            false,
                            occurredAt));
                }
            }
        }

        incidents.sort(Comparator.comparingLong(IncidentItem::occurredAt).reversed()
                .thenComparing(IncidentItem::incidentId));

        List<IncidentItem> afterAnchor = new ArrayList<>();
        for (IncidentItem item : incidents) {
            if (anchor == null || isAfterCursor(item.occurredAt(), item.incidentId(), anchor)) {
                afterAnchor.add(item);
            }
        }

        boolean hasMore = afterAnchor.size() > limit;
        List<IncidentItem> pageItems = hasMore
                ? List.copyOf(afterAnchor.subList(0, limit))
                : List.copyOf(afterAnchor);
        String nextCursor = hasMore && !pageItems.isEmpty()
                ? encodeCursor(
                        pageItems.getLast().occurredAt(),
                        pageItems.getLast().incidentId())
                : null;
        return new IncidentPage(pageItems, nextCursor, hasMore);
    }

    public List<String> listRetryableDeliveryIds(TenantContext tenant, String channelId) {
        String actorId = requireActor(tenant);
        String cleanChannelId = requireNonBlank(channelId, "channelId");
        requireChannelOperator(tenant.tenantId(), actorId, cleanChannelId);
        return queryStore.listRetryableDeliveryIds(
                tenant.tenantId(), actorId, cleanChannelId, DEFAULT_PAGE_LIMIT);
    }

    public ChannelDeliveryBatchRetryResult retryChannelDeliveries(
            TenantContext tenant,
            String channelId,
            List<String> explicitDeliveryIds,
            String idempotencyKey) {
        String actorId = requireActor(tenant);
        String cleanChannelId = requireNonBlank(channelId, "channelId");
        String cleanIdempotencyKey = requireNonBlank(idempotencyKey, "idempotencyKey");
        if (cleanIdempotencyKey.length() > MAX_IDEMPOTENCY_KEY_LENGTH) {
            throw new ManagedAgentException(
                    400, "invalid_request", "idempotencyKey exceeds maximum length.");
        }
        requireChannelOperator(tenant.tenantId(), actorId, cleanChannelId);
        List<String> normalizedExplicit = explicitDeliveryIds == null
                ? null : List.copyOf(explicitDeliveryIds);
        String digestBasis = normalizedExplicit == null
                ? "auto" : String.join("\u0000", normalizedExplicit);
        String requestDigest = ManagedSchemaKeys.key(
                "status-channel-batch-retry", tenant.tenantId(), cleanChannelId, digestBasis);
        Optional<DeliveryRetryReceipt> existing = queryStore.findDeliveryRetryReceipt(
                tenant.tenantId(), cleanChannelId, cleanIdempotencyKey);
        List<String> targetIds = null;
        String planJson = null;
        if (existing.isPresent()) {
            DeliveryRetryReceipt receipt = existing.get();
            if ("PENDING".equalsIgnoreCase(receipt.state()) && receipt.resultJson() == null) {
                if (!actorId.equals(receipt.actorId())
                        || !requestDigest.equals(receipt.requestDigest())) {
                    throw new ManagedAgentException(
                            409,
                            "idempotency_conflict",
                            "The idempotencyKey is bound to another actor or retry request.");
                }
                targetIds = resolveBatchTargets(
                        tenant.tenantId(), actorId, cleanChannelId, normalizedExplicit);
                planJson = serializeBatchRetryResult(null, targetIds);
                if (queryStore.fillPendingDeliveryRetryReceiptResultIfAbsent(
                        tenant.tenantId(), actorId, cleanChannelId, cleanIdempotencyKey,
                        requestDigest, planJson, clock.millis())) {
                    return executeBatchTargets(
                            tenant, cleanChannelId, cleanIdempotencyKey, targetIds);
                }
                Optional<DeliveryRetryReceipt> replanned = queryStore.findDeliveryRetryReceipt(
                        tenant.tenantId(), cleanChannelId, cleanIdempotencyKey);
                if (replanned.isPresent()) {
                    return resumeOrReplayBatch(
                            tenant, actorId, cleanChannelId, cleanIdempotencyKey,
                            replanned.get(), requestDigest);
                }
            } else {
                return resumeOrReplayBatch(
                        tenant, actorId, cleanChannelId, cleanIdempotencyKey,
                        receipt, requestDigest);
            }
        }
        if (targetIds == null) {
            targetIds = resolveBatchTargets(
                    tenant.tenantId(), actorId, cleanChannelId, normalizedExplicit);
            planJson = serializeBatchRetryResult(null, targetIds);
        }
        long now = clock.millis();
        boolean reserved = queryStore.tryReserveDeliveryRetryReceipt(
                tenant.tenantId(), actorId, cleanChannelId,
                cleanIdempotencyKey, requestDigest, planJson, now);
        if (!reserved) {
            DeliveryRetryReceipt raced = queryStore.findDeliveryRetryReceipt(
                            tenant.tenantId(), cleanChannelId, cleanIdempotencyKey)
                    .orElseThrow(() -> new ManagedAgentException(
                            409, "retry_in_progress", "Channel delivery retry is in progress."));
            return resumeOrReplayBatch(
                    tenant, actorId, cleanChannelId, cleanIdempotencyKey,
                    raced, requestDigest);
        }
        return executeBatchTargets(
                tenant, cleanChannelId, cleanIdempotencyKey, targetIds);
    }

    private List<String> resolveBatchTargets(
            String tenantId,
            String actorId,
            String cleanChannelId,
            List<String> normalizedExplicit) {
        try {
            if (normalizedExplicit != null) {
                verifyBatchTargetsVisible(tenantId, actorId, cleanChannelId, normalizedExplicit);
                return normalizedExplicit;
            }
            return queryStore.listRetryableDeliveryIds(
                    tenantId, actorId, cleanChannelId, DEFAULT_PAGE_LIMIT);
        } catch (ManagedAgentException domainError) {
            throw domainError;
        } catch (RuntimeException unexpected) {
            throw new ManagedAgentException(
                    500, "delivery_retry_failed", "Failed to schedule channel delivery retry.");
        }
    }

    private ChannelTargetRow requireChannelOperator(
            String tenantId, String actorId, String cleanChannelId) {
        ChannelTargetRow channel = queryStore.findChannelTarget(tenantId, cleanChannelId)
                .orElseThrow(() -> new ManagedAgentException(
                        404, "channel_not_found", "The requested channel was not found."));
        List<ReadableWorkspaceRow> access = queryStore.listReadableWorkspaces(
                tenantId, actorId, channel.workspaceId());
        if (access.isEmpty()) {
            throw new ManagedAgentException(
                    404, "channel_not_found", "The requested channel was not found.");
        }
        if (!access.getFirst().role().atLeast(WorkspaceAccess.OPERATOR)) {
            throw new ManagedAgentException(
                    403,
                    "workspace_operation_forbidden",
                    "Workspace OPERATOR or OWNER access is required to retry channel deliveries.");
        }
        return channel;
    }

    private static String batchDeliveryRetryKey(String baseKey, String deliveryId) {
        return ManagedSchemaKeys.key("status-delivery-batch-item", baseKey, deliveryId);
    }

    private ChannelDeliveryBatchRetryResult resumeOrReplayBatch(
            TenantContext tenant,
            String actorId,
            String cleanChannelId,
            String cleanIdempotencyKey,
            DeliveryRetryReceipt receipt,
            String requestDigest) {
        if (!actorId.equals(receipt.actorId())
                || !requestDigest.equals(receipt.requestDigest())) {
            throw new ManagedAgentException(
                    409,
                    "idempotency_conflict",
                    "The idempotencyKey is bound to another actor or retry request.");
        }
        BatchRetryStored stored = parseBatchReceipt(receipt.resultJson());
        if ("COMPLETED".equalsIgnoreCase(receipt.state()) && stored != null
                && stored.result() != null) {
            verifyBatchTargetsVisible(
                    tenant.tenantId(), actorId, cleanChannelId, stored.targetDeliveryIds());
            ChannelDeliveryBatchRetryResult result = stored.result();
            return new ChannelDeliveryBatchRetryResult(
                    result.channelId(), result.deliveryId(), result.resentDeliveryId(),
                    result.state(), result.acceptedCount(), result.skippedCount(), true);
        }
        if ("PENDING".equalsIgnoreCase(receipt.state()) && stored != null
                && stored.result() == null && stored.targetDeliveryIds() != null) {
            verifyBatchTargetsVisible(
                    tenant.tenantId(), actorId, cleanChannelId, stored.targetDeliveryIds());
            return executeBatchTargets(
                    tenant, cleanChannelId, cleanIdempotencyKey, stored.targetDeliveryIds());
        }
        throw new ManagedAgentException(
                409,
                "retry_in_progress",
                "A delivery retry with this idempotencyKey is currently in progress.");
    }

    private ChannelDeliveryBatchRetryResult executeBatchTargets(
            TenantContext tenant,
            String cleanChannelId,
            String cleanIdempotencyKey,
            List<String> targetIds) {
        int accepted = 0;
        int skipped = 0;
        boolean allReplayed = true;
        ChannelDeliveryRetryResult last = null;
        for (String deliveryId : targetIds) {
            String subKey = batchDeliveryRetryKey(cleanIdempotencyKey, deliveryId);
            try {
                ChannelDeliveryRetryResult result = retryChannelDelivery(
                        tenant, cleanChannelId, deliveryId, subKey);
                last = result;
                accepted++;
                if (!result.replayed()) {
                    allReplayed = false;
                }
            } catch (ManagedAgentException ex) {
                if ("delivery_not_retryable".equals(ex.getCode())) {
                    skipped++;
                } else {
                    throw ex;
                }
            }
        }
        ChannelDeliveryBatchRetryResult outcome = new ChannelDeliveryBatchRetryResult(
                cleanChannelId,
                last == null ? null : last.deliveryId(),
                last == null ? null : last.resentDeliveryId(),
                last == null ? null : last.state(),
                accepted,
                skipped,
                allReplayed && accepted > 0);
        queryStore.completeDeliveryRetryReceipt(
                tenant.tenantId(), cleanChannelId, cleanIdempotencyKey,
                serializeBatchRetryResult(outcome, targetIds), clock.millis());
        return outcome;
    }

    private void verifyBatchTargetsVisible(
            String tenantId, String actorId, String cleanChannelId, List<String> targetIds) {
        if (targetIds == null) {
            return;
        }
        for (String deliveryId : targetIds) {
            ChannelDeliveryRow delivery = queryStore.findChannelDelivery(
                            tenantId, cleanChannelId, deliveryId)
                    .orElseThrow(() -> new ManagedAgentException(
                            404, "delivery_not_found", "The requested delivery was not found."));
            if (queryStore.isSessionHiddenByOwnerOnly(
                    tenantId, delivery.sourceSessionId(), actorId)) {
                throw new ManagedAgentException(
                        404, "delivery_not_found", "The requested delivery was not found.");
            }
        }
    }

    private BatchRetryStored parseBatchReceipt(String resultJson) {
        if (resultJson == null) {
            return null;
        }
        try {
            return OBJECT_MAPPER.readValue(resultJson, BatchRetryStored.class);
        } catch (Exception parseError) {
            throw new ManagedAgentException(
                    500, "delivery_retry_failed", "Failed to read channel delivery retry receipt.");
        }
    }

    private String serializeBatchRetryResult(
            ChannelDeliveryBatchRetryResult result, List<String> targetDeliveryIds) {
        try {
            return OBJECT_MAPPER.writeValueAsString(
                    new BatchRetryStored(result, List.copyOf(targetDeliveryIds)));
        } catch (Exception error) {
            throw new ManagedAgentException(
                    500, "delivery_retry_failed", "Failed to persist channel delivery retry receipt.");
        }
    }

    private record BatchRetryStored(
            ChannelDeliveryBatchRetryResult result,
            List<String> targetDeliveryIds) {
    }

    public ChannelDeliveryRetryResult retryChannelDelivery(
            TenantContext tenant,
            String channelId,
            String deliveryId,
            String idempotencyKey) {
        String actorId = requireActor(tenant);
        String cleanChannelId = requireNonBlank(channelId, "channelId");
        String cleanDeliveryId = requireNonBlank(deliveryId, "deliveryId");
        String cleanIdempotencyKey = requireNonBlank(idempotencyKey, "idempotencyKey");
        if (cleanIdempotencyKey.length() > MAX_IDEMPOTENCY_KEY_LENGTH) {
            throw new ManagedAgentException(
                    400, "invalid_request", "idempotencyKey exceeds maximum length.");
        }
        requireChannelOperator(tenant.tenantId(), actorId, cleanChannelId);
        ChannelDeliveryRow delivery = queryStore.findChannelDelivery(
                        tenant.tenantId(), cleanChannelId, cleanDeliveryId)
                .orElseThrow(() -> new ManagedAgentException(
                        404, "delivery_not_found", "The requested delivery was not found."));
        if (queryStore.isSessionHiddenByOwnerOnly(
                tenant.tenantId(), delivery.sourceSessionId(), actorId)) {
            throw new ManagedAgentException(
                    404, "delivery_not_found", "The requested delivery was not found.");
        }

        String requestDigest = ManagedSchemaKeys.key(
                "status-delivery-retry", tenant.tenantId(), cleanChannelId, cleanDeliveryId);
        Optional<DeliveryRetryReceipt> existing = queryStore.findDeliveryRetryReceipt(
                tenant.tenantId(), cleanChannelId, cleanIdempotencyKey);
        if (existing.isPresent()) {
            DeliveryRetryReceipt receipt = existing.get();
            if ("PENDING".equalsIgnoreCase(receipt.state())) {
                return takeOverPendingDeliveryRetry(
                        tenant, actorId, delivery, cleanIdempotencyKey, receipt, requestDigest);
            }
            return replayOrReject(receipt, requestDigest, actorId);
        }

        String currentState = safeState(delivery.transportState(), "");
        if (!RETRYABLE_DELIVERY_STATES.contains(currentState)) {
            throw new ManagedAgentException(
                    409,
                    "delivery_not_retryable",
                    "The channel delivery is not in a retryable state.");
        }

        long now = clock.millis();
        boolean reserved = queryStore.tryReserveDeliveryRetryReceipt(
                tenant.tenantId(),
                actorId,
                cleanChannelId,
                cleanIdempotencyKey,
                requestDigest,
                null,
                now);
        if (!reserved) {
            DeliveryRetryReceipt raced = queryStore.findDeliveryRetryReceipt(
                            tenant.tenantId(), cleanChannelId, cleanIdempotencyKey)
                    .orElseThrow(() -> new ManagedAgentException(
                            409, "retry_in_progress", "Channel delivery retry is in progress."));
            if ("PENDING".equalsIgnoreCase(raced.state())) {
                return takeOverPendingDeliveryRetry(
                        tenant, actorId, delivery, cleanIdempotencyKey, raced, requestDigest);
            }
            return replayOrReject(raced, requestDigest, actorId);
        }

        return executeAndCompleteDeliveryRetry(
                tenant.tenantId(), delivery, cleanIdempotencyKey, now);
    }

    private ChannelDeliveryRetryResult takeOverPendingDeliveryRetry(
            TenantContext tenant,
            String actorId,
            ChannelDeliveryRow delivery,
            String cleanIdempotencyKey,
            DeliveryRetryReceipt receipt,
            String requestDigest) {
        if (!actorId.equals(receipt.actorId())
                || !requestDigest.equals(receipt.requestDigest())) {
            throw new ManagedAgentException(
                    409,
                    "idempotency_conflict",
                    "The idempotencyKey is bound to another actor or retry request.");
        }
        return executeAndCompleteDeliveryRetry(
                tenant.tenantId(), delivery, cleanIdempotencyKey, clock.millis());
    }

    private ChannelDeliveryRetryResult executeAndCompleteDeliveryRetry(
            String tenantId,
            ChannelDeliveryRow delivery,
            String cleanIdempotencyKey,
            long nowMs) {
        try {
            ChannelDeliveryRetryResult outcome = executeChannelDeliveryRetry(
                    tenantId, delivery, cleanIdempotencyKey, nowMs);
            String resultJson = serializeRetryResult(outcome);
            queryStore.completeDeliveryRetryReceipt(
                    tenantId, delivery.channelId(), cleanIdempotencyKey, resultJson, clock.millis());
            return outcome;
        } catch (ManagedAgentException domainError) {
            if (domainError.getStatus() < 500) {
                queryStore.deletePendingDeliveryRetryReceipt(
                        tenantId, delivery.channelId(), cleanIdempotencyKey);
            }
            throw domainError;
        } catch (RuntimeException unexpected) {
            throw new ManagedAgentException(
                    500, "delivery_retry_failed", "Failed to schedule channel delivery retry.");
        }
    }

    private ChannelDeliveryRetryResult executeChannelDeliveryRetry(
            String tenantId,
            ChannelDeliveryRow delivery,
            String idempotencyKey,
            long nowMs) {
        ManagedChannelService channelService = channelServiceProvider.getIfAvailable();
        if (channelService != null
                && settings.getHarness() != null
                && settings.getHarness().isEnabled()
                && delivery.claimedAt() != null
                && delivery.sourceSessionId() != null) {
            ResendResponse resent = channelService.resend(
                    tenantId, delivery.channelId(), delivery.deliveryId(), idempotencyKey);
            return new ChannelDeliveryRetryResult(
                    delivery.channelId(),
                    delivery.deliveryId(),
                    resent.deliveryId(),
                    safeState(resent.delivery() == null ? "planned" : resent.delivery().state(), "planned"),
                    false);
        }
        String resentDeliveryId = "retry-" + ManagedSchemaKeys.key(
                "resent", tenantId, delivery.channelId(), delivery.deliveryId(), idempotencyKey)
                .substring(0, 24);
        Optional<ChannelDeliveryRow> existingRetry = queryStore.findChannelDelivery(
                tenantId, delivery.channelId(), resentDeliveryId);
        if (existingRetry.isPresent()) {
            return new ChannelDeliveryRetryResult(
                    delivery.channelId(),
                    delivery.deliveryId(),
                    resentDeliveryId,
                    safeState(existingRetry.get().transportState(), "planned"),
                    false);
        }
        if (!RETRYABLE_DELIVERY_STATES.contains(safeState(delivery.transportState(), ""))) {
            throw new ManagedAgentException(
                    409,
                    "delivery_not_retryable",
                    "The channel delivery is not in a retryable state.");
        }
        String createdId = queryStore.enqueuePlannedDeliveryRetry(
                tenantId, delivery, resentDeliveryId, nowMs);
        return new ChannelDeliveryRetryResult(
                delivery.channelId(),
                delivery.deliveryId(),
                createdId,
                "planned",
                false);
    }

    private ChannelDeliveryRetryResult replayOrReject(
            DeliveryRetryReceipt receipt,
            String requestDigest,
            String actorId) {
        if (!actorId.equals(receipt.actorId())
                || !requestDigest.equals(receipt.requestDigest())) {
            throw new ManagedAgentException(
                    409,
                    "idempotency_conflict",
                    "The idempotencyKey is bound to another actor or retry request.");
        }
        if (!"COMPLETED".equalsIgnoreCase(receipt.state()) || receipt.resultJson() == null) {
            throw new ManagedAgentException(
                    409,
                    "retry_in_progress",
                    "A delivery retry with this idempotencyKey is currently in progress.");
        }
        try {
            ChannelDeliveryRetryResult stored = OBJECT_MAPPER.readValue(
                    receipt.resultJson(), ChannelDeliveryRetryResult.class);
            return new ChannelDeliveryRetryResult(
                    stored.channelId(),
                    stored.deliveryId(),
                    stored.resentDeliveryId(),
                    stored.state(),
                    true);
        } catch (Exception parseError) {
            throw new ManagedAgentException(
                    500, "delivery_retry_failed", "Failed to read channel delivery retry receipt.");
        }
    }

    private String serializeRetryResult(ChannelDeliveryRetryResult result) {
        try {
            return OBJECT_MAPPER.writeValueAsString(result);
        } catch (Exception error) {
            throw new ManagedAgentException(
                    500, "delivery_retry_failed", "Failed to persist channel delivery retry receipt.");
        }
    }

    private List<ReadableWorkspaceRow> resolveReadableWorkspaces(
            String tenantId,
            String actorId,
            String workspaceIdFilter) {
        List<ReadableWorkspaceRow> rows = queryStore.listReadableWorkspaces(
                tenantId, actorId, workspaceIdFilter);
        if (workspaceIdFilter != null && rows.isEmpty()) {
            throw new ManagedAgentException(
                    404, "workspace_not_found", "The requested workspace was not found.");
        }
        return rows;
    }

    private static String requireActor(TenantContext tenant) {
        if (tenant == null || tenant.tenantId() == null || tenant.tenantId().isBlank()) {
            throw new ManagedAgentException(400, "invalid_tenant", "Tenant context is required.");
        }
        if (tenant.actorId() == null || tenant.actorId().isBlank()) {
            throw new ManagedAgentException(
                    401, "actor_required", "An authenticated actor identity is required.");
        }
        return tenant.actorId();
    }

    private static String requireNonBlank(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new ManagedAgentException(
                    400, "invalid_request", field + " is required.");
        }
        return value.trim();
    }

    private static String normalizeOptional(String value) {
        if (value == null || value.isBlank()) {
            return null;
        }
        return value.trim();
    }

    private static String normalizeFilter(
            String value,
            Set<String> allowed,
            String defaultValue) {
        String normalized = value == null || value.isBlank()
                ? defaultValue
                : value.trim().toLowerCase(Locale.ROOT);
        if (!allowed.contains(normalized)) {
            throw new ManagedAgentException(
                    400, "invalid_request", "Unsupported filter value.");
        }
        return normalized;
    }

    private static int clampLimit(Integer limit) {
        if (limit == null) {
            return DEFAULT_PAGE_LIMIT;
        }
        if (limit < 1 || limit > MAX_PAGE_LIMIT) {
            throw new ManagedAgentException(
                    400, "invalid_request", "limit must be between 1 and " + MAX_PAGE_LIMIT + ".");
        }
        return limit;
    }

    private static QuotaDimension quotaDimension(long used, long limit) {
        long safeUsed = Math.max(0L, used);
        long safeLimit = Math.max(0L, limit);
        String state;
        if (safeLimit == 0L || safeUsed >= safeLimit) {
            state = "exhausted";
        } else if ((double) safeUsed / (double) safeLimit >= NEAR_LIMIT_RATIO) {
            state = "near_limit";
        } else {
            state = "ok";
        }
        return new QuotaDimension(safeUsed, safeLimit, state);
    }

    private static boolean isRunningTurn(SessionRowData session) {
        return session.activeTurnStatus() != null
                && ACTIVE_TURN_STATES.contains(session.activeTurnStatus().toUpperCase(Locale.ROOT));
    }

    private static boolean isRecoveryBlocked(SessionRowData session) {
        if (session.hasRecoveryBlockedMessage()) {
            return true;
        }
        if ("RECOVERY_BLOCKED".equalsIgnoreCase(session.activeTurnStatus())) {
            return true;
        }
        String recoveryStatus = session.recoveryStatus();
        return recoveryStatus != null
                && recoveryStatus.toLowerCase(Locale.ROOT).contains("blocked");
    }

    private static String mapRuntimeState(String workspaceState, String bindingState) {
        if ("DRAINING".equalsIgnoreCase(workspaceState)) {
            return "DRAINING";
        }
        if (bindingState == null || bindingState.isBlank()) {
            return "IDLE";
        }
        return switch (bindingState.toUpperCase(Locale.ROOT)) {
            case "READY" -> "READY";
            case "PROVISIONING" -> "PROVISIONING";
            case "DRAINING" -> "DRAINING";
            case "RECOVERY_BLOCKED", "OPERATOR_RECOVERY", "LOST" -> "DEGRADED";
            case "FAILED" -> "FAILED";
            default -> "IDLE";
        };
    }

    private static String safeState(String raw, String fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        String normalized = raw.trim().toLowerCase(Locale.ROOT);
        for (int i = 0; i < normalized.length(); i++) {
            char ch = normalized.charAt(i);
            boolean ok = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
                    || ch == '_' || ch == '-';
            if (!ok) {
                return fallback;
            }
        }
        return normalized;
    }

    private static String resolveServerVersion() {
        Package pkg = ManagedStatusService.class.getPackage();
        String version = pkg == null ? null : pkg.getImplementationVersion();
        return version == null || version.isBlank() ? "managed-agent" : version;
    }

    private static CursorAnchor decodeCursor(String cursor) {
        if (cursor == null || cursor.isBlank()) {
            return null;
        }
        try {
            String decoded = new String(
                    Base64.getUrlDecoder().decode(cursor.trim()),
                    StandardCharsets.UTF_8);
            int sep = decoded.indexOf(':');
            if (sep <= 0 || sep >= decoded.length() - 1) {
                throw new IllegalArgumentException("Malformed cursor");
            }
            long timestamp = Long.parseLong(decoded.substring(0, sep));
            String id = decoded.substring(sep + 1);
            return new CursorAnchor(timestamp, id);
        } catch (IllegalArgumentException invalid) {
            throw new ManagedAgentException(
                    400, "invalid_cursor", "The pagination cursor is invalid.");
        }
    }

    private static String encodeCursor(long timestamp, String id) {
        String raw = timestamp + ":" + id;
        return Base64.getUrlEncoder().withoutPadding()
                .encodeToString(raw.getBytes(StandardCharsets.UTF_8));
    }

    private static boolean isAfterCursor(long timestamp, String id, CursorAnchor anchor) {
        if (timestamp < anchor.timestamp()) {
            return true;
        }
        return timestamp == anchor.timestamp() && id.compareTo(anchor.id()) > 0;
    }

    private record CursorAnchor(long timestamp, String id) {
    }

    private static final class WorkspaceAccumulator {
        int activeSessions;
        int runningTurns;
        int queuedMessages;
        int pendingApprovals;
        int failedDeliveries;
        int failedSchedules;
        Long lastActiveAt;
        String recoverySessionId;
        String recoveryTurnId;
    }
}
