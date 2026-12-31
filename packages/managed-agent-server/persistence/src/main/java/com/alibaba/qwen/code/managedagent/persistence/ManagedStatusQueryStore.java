package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/**
 * Read-only JDBC aggregation store for Surface A tenant status APIs.
 * Reads only durable SQL state and never probes or wakes IDLE runtimes.
 */
@Repository
public class ManagedStatusQueryStore implements StatusQueryStore {
    private static final String RETRY_KEY_PREFIX = "status-delivery-retry:";
    private static final String RETRY_OPERATION = "status_channel_delivery_retry";

    private final JdbcTemplate jdbc;

    public ManagedStatusQueryStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public List<ReadableWorkspaceRow> listReadableWorkspaces(
            String tenantId,
            String actorId,
            String workspaceIdFilter) {
        List<Object> args = new ArrayList<>();
        StringBuilder sql = new StringBuilder(
                "SELECT w.workspace_id, w.display_name, w.state,"
                        + " COALESCE(s.storage_kind, 'UNREGISTERED') AS storage_kind,"
                        + " COALESCE(s.registration_state, 'UNREGISTERED') AS storage_state,"
                        + " a.role"
                        + " FROM ma_workspace_access a"
                        + " JOIN ma_workspace w"
                        + " ON w.tenant_id = a.tenant_id AND w.workspace_id = a.workspace_id"
                        + " LEFT JOIN ma_storage s"
                        + " ON s.tenant_id = w.tenant_id AND s.storage_id = w.storage_id"
                        + " WHERE a.tenant_id = ? AND a.actor_id = ?"
                        + " AND w.workspace_kind = 'ROOT' AND w.state <> 'REMOVED'");
        args.add(tenantId);
        args.add(actorId);
        if (workspaceIdFilter != null && !workspaceIdFilter.isBlank()) {
            sql.append(" AND w.workspace_id = ?");
            args.add(workspaceIdFilter);
        }
        sql.append(" ORDER BY w.gmt_create DESC, w.workspace_id ASC");
        return jdbc.query(
                sql.toString(),
                (rs, rowNum) -> new ReadableWorkspaceRow(
                        rs.getString("workspace_id"),
                        rs.getString("display_name"),
                        rs.getString("state"),
                        rs.getString("storage_kind"),
                        rs.getString("storage_state"),
                        WorkspaceAccess.valueOf(rs.getString("role"))),
                args.toArray());
    }

    @Override
    public Map<String, WorkspaceRuntimeRow> latestRuntimeStates(
            String tenantId,
            Collection<String> workspaceIds) {
        if (workspaceIds.isEmpty()) {
            return Map.of();
        }
        List<Object> args = new ArrayList<>();
        args.add(tenantId);
        args.addAll(workspaceIds);
        String sql = "SELECT workspace_id, binding_state, last_active_at, last_health_at"
                + " FROM ma_runtime_binding"
                + " WHERE tenant_id = ? AND workspace_id IN ("
                + placeholders(workspaceIds.size()) + ")"
                + " ORDER BY last_active_at DESC, id DESC";
        Map<String, WorkspaceRuntimeRow> aggregated = new LinkedHashMap<>();
        jdbc.query(sql, rs -> {
            String workspaceId = rs.getString("workspace_id");
            String state = rs.getString("binding_state");
            long lastActive = rs.getLong("last_active_at");
            Long lastActiveObj = rs.wasNull() ? null : lastActive;
            long lastHealth = rs.getLong("last_health_at");
            Long lastHealthObj = rs.wasNull() ? null : lastHealth;
            WorkspaceRuntimeRow existing = aggregated.get(workspaceId);
            if (existing == null) {
                aggregated.put(workspaceId, new WorkspaceRuntimeRow(
                        workspaceId, state, lastActiveObj, lastHealthObj));
            } else {
                String preferred = bindingStatePriority(state)
                        > bindingStatePriority(existing.bindingState())
                        ? state : existing.bindingState();
                Long latestTs = existing.lastActiveAt();
                if (lastActiveObj != null
                        && (latestTs == null || lastActiveObj > latestTs)) {
                    latestTs = lastActiveObj;
                }
                Long latestHealth = existing.lastHealthAt();
                if (lastHealthObj != null
                        && (latestHealth == null || lastHealthObj > latestHealth)) {
                    latestHealth = lastHealthObj;
                }
                aggregated.put(workspaceId, new WorkspaceRuntimeRow(
                        workspaceId, preferred, latestTs, latestHealth));
            }
        }, args.toArray());
        return aggregated;
    }

    @Override
    public List<SessionRowData> listVisibleSessions(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds) {
        if (workspaceIds.isEmpty()) {
            return List.of();
        }
        List<Object> args = new ArrayList<>();
        args.add(tenantId);
        args.addAll(workspaceIds);
        args.add(actorId);
        String sql = "SELECT s.session_id, s.workspace_id, s.title, s.status,"
                + " s.owner_actor_key, s.owner_only, s.is_recovery_protected,"
                + " s.gmt_modified,"
                + " (SELECT h.recovery_status FROM ma_session_head h"
                + "   WHERE h.tenant_id = s.tenant_id AND h.session_id = s.session_id"
                + "   AND h.head_kind = 'MANAGED_SESSION' LIMIT 1) AS recovery_status,"
                + " (SELECT t.turn_id FROM ma_turn t"
                + "   WHERE t.tenant_id = s.tenant_id AND t.session_id = s.session_id"
                + "   AND t.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING', 'RECOVERY_BLOCKED')"
                + "   ORDER BY t.gmt_modified DESC, t.id DESC LIMIT 1) AS active_turn_id,"
                + " (SELECT t.status FROM ma_turn t"
                + "   WHERE t.tenant_id = s.tenant_id AND t.session_id = s.session_id"
                + "   AND t.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING', 'RECOVERY_BLOCKED')"
                + "   ORDER BY t.gmt_modified DESC, t.id DESC LIMIT 1) AS active_turn_status,"
                + " COALESCE((SELECT t.retry_count FROM ma_turn t"
                + "   WHERE t.tenant_id = s.tenant_id AND t.session_id = s.session_id"
                + "   AND t.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING', 'RECOVERY_BLOCKED')"
                + "   ORDER BY t.gmt_modified DESC, t.id DESC LIMIT 1), 0) AS active_turn_retry_count,"
                + " (SELECT COUNT(*) FROM ma_user_message m"
                + "   WHERE m.tenant_id = s.tenant_id AND m.session_id = s.session_id"
                + "   AND m.state = 'queued') AS queued_messages,"
                + " COALESCE((SELECT q.is_paused FROM ma_user_message_queue q"
                + "   WHERE q.tenant_id = s.tenant_id AND q.session_id = s.session_id"
                + "   LIMIT 1), 0) AS queue_paused,"
                + " (SELECT COUNT(*) FROM ma_user_message m"
                + "   WHERE m.tenant_id = s.tenant_id AND m.session_id = s.session_id"
                + "   AND m.state = 'recovery_blocked') AS blocked_messages,"
                + " (SELECT COUNT(*) FROM ma_session_record r"
                + "   WHERE r.tenant_id = s.tenant_id AND r.session_id = s.session_id"
                + "   AND r.record_kind = 'ACTION' AND r.state = 'requested') AS pending_approvals"
                + " FROM ma_session s"
                + " WHERE s.tenant_id = ? AND s.session_kind = 'PUBLIC'"
                + " AND s.status NOT IN ('DELETED', 'IMPORTING')"
                + " AND s.deleted_at IS NULL AND s.retired_at IS NULL"
                + " AND s.workspace_id IN (" + placeholders(workspaceIds.size()) + ")"
                + " AND (s.owner_only = 0 OR s.owner_actor_key = ?)"
                + " ORDER BY s.gmt_modified DESC, s.session_id ASC";
        return jdbc.query(
                sql,
                (rs, rowNum) -> new SessionRowData(
                        rs.getString("session_id"),
                        rs.getString("workspace_id"),
                        rs.getString("title"),
                        rs.getString("status"),
                        rs.getString("owner_actor_key"),
                        rs.getInt("owner_only") == 1,
                        rs.getInt("is_recovery_protected") == 1,
                        rs.getString("recovery_status"),
                        rs.getString("active_turn_id"),
                        rs.getString("active_turn_status"),
                        rs.getInt("active_turn_retry_count"),
                        rs.getInt("queued_messages"),
                        rs.getInt("queue_paused") == 1,
                        rs.getInt("pending_approvals"),
                        rs.getInt("blocked_messages") > 0,
                        rs.getLong("gmt_modified")),
                args.toArray());
    }

    @Override
    public TenantUsageSnapshot measureVisibleUsage(
            String tenantId, String actorId, Collection<String> workspaceIds) {
        if (workspaceIds == null || workspaceIds.isEmpty()) {
            return new TenantUsageSnapshot(0L, 0L, 0L, 0L);
        }
        String marks = placeholders(workspaceIds.size());
        List<Object> sessionArgs = new ArrayList<>(workspaceIds);
        sessionArgs.add(0, tenantId);
        sessionArgs.add(actorId);
        long activeSessions = queryLong(
                "SELECT COUNT(*) FROM ma_session s"
                        + " WHERE s.tenant_id = ? AND s.session_kind = 'PUBLIC'"
                        + " AND s.status = 'ACTIVE' AND s.deleted_at IS NULL AND s.retired_at IS NULL"
                        + " AND s.workspace_id IN (" + marks + ")"
                        + " AND (s.owner_only = 0 OR s.owner_actor_key = ?)",
                sessionArgs.toArray());
        List<Object> turnArgs = new ArrayList<>(workspaceIds);
        turnArgs.add(0, tenantId);
        turnArgs.add(actorId);
        long concurrentTurns = queryLong(
                "SELECT COUNT(*) FROM ma_turn t JOIN ma_session s"
                        + " ON s.tenant_id = t.tenant_id AND s.session_id = t.session_id"
                        + " WHERE t.tenant_id = ? AND t.status IN"
                        + " ('ACCEPTED', 'RUNNING', 'CANCELLING', 'RECOVERY_BLOCKED')"
                        + " AND s.workspace_id IN (" + marks + ")"
                        + " AND (s.owner_only = 0 OR s.owner_actor_key = ?)",
                turnArgs.toArray());
        List<Object> wsArgs = new ArrayList<>(workspaceIds);
        wsArgs.add(0, tenantId);
        long workspaces = queryLong(
                "SELECT COUNT(*) FROM ma_workspace"
                        + " WHERE tenant_id = ? AND workspace_kind = 'ROOT' AND state <> 'REMOVED'"
                        + " AND workspace_id IN (" + marks + ")",
                wsArgs.toArray());
        List<Object> captureArgs = new ArrayList<>(workspaceIds);
        captureArgs.add(0, tenantId);
        captureArgs.add(actorId);
        long captureBytes = queryLong(
                "SELECT COALESCE(SUM(c.capture_used_bytes + c.producer_used_bytes"
                        + " + c.admission_used_bytes), 0)"
                        + " FROM ma_output_capture c LEFT JOIN ma_session s"
                        + " ON s.tenant_id = c.tenant_id AND s.session_id = c.session_id"
                        + " WHERE c.tenant_id = ? AND c.state <> 'NOT_STARTED'"
                        + " AND c.workspace_id IN (" + marks + ")"
                        + " AND (s.session_id IS NULL OR s.owner_only = 0 OR s.owner_actor_key = ?)",
                captureArgs.toArray());
        List<Object> resourceArgs = new ArrayList<>(workspaceIds);
        resourceArgs.add(0, tenantId);
        resourceArgs.add(actorId);
        long resourceBytes = queryLong(
                "SELECT COALESCE(SUM(r.byte_length), 0)"
                        + " FROM ma_resource r JOIN ma_session s"
                        + " ON s.tenant_id = r.tenant_id AND s.session_id = r.session_id"
                        + " WHERE r.tenant_id = ?"
                        + " AND r.state IN ('ALLOCATED', 'PUBLISHED', 'REFERENCED')"
                        + " AND s.workspace_id IN (" + marks + ")"
                        + " AND (s.owner_only = 0 OR s.owner_actor_key = ?)",
                resourceArgs.toArray());
        return new TenantUsageSnapshot(
                activeSessions, concurrentTurns, workspaces, captureBytes + resourceBytes);
    }

    @Override
    public List<ChannelSummaryRow> listChannelSummaries(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds) {
        if (workspaceIds.isEmpty()) {
            return List.of();
        }
        List<Object> args = new ArrayList<>();
        args.add(actorId);
        args.add(actorId);
        args.add(tenantId);
        args.addAll(workspaceIds);
        String sql = "SELECT c.channel_id, c.platform, c.workspace_id, c.state, c.gmt_modified,"
                + " (SELECT COUNT(*) FROM ma_delivery d"
                + "   LEFT JOIN ma_session s"
                + "   ON s.tenant_id = d.tenant_id AND s.session_id = d.source_session_id"
                + "   WHERE d.delivery_kind = 'CHANNEL' AND d.tenant_id = c.tenant_id"
                + "   AND d.source_scope_id = c.channel_id"
                + "   AND d.transport_state IN ('planned', 'sending', 'partial')"
                + "   AND (s.session_id IS NULL OR s.owner_only = 0 OR s.owner_actor_key = ?))"
                + "   AS pending_deliveries,"
                + " (SELECT COUNT(*) FROM ma_delivery d"
                + "   LEFT JOIN ma_session s"
                + "   ON s.tenant_id = d.tenant_id AND s.session_id = d.source_session_id"
                + "   WHERE d.delivery_kind = 'CHANNEL' AND d.tenant_id = c.tenant_id"
                + "   AND d.source_scope_id = c.channel_id"
                + "   AND d.transport_state IN ('rejected', 'unknown')"
                + "   AND (s.session_id IS NULL OR s.owner_only = 0 OR s.owner_actor_key = ?))"
                + "   AS failed_deliveries"
                + " FROM ma_channel_instance c"
                + " WHERE c.tenant_id = ? AND c.workspace_id IN ("
                + placeholders(workspaceIds.size()) + ")"
                + " ORDER BY c.gmt_modified DESC, c.channel_id ASC";
        return jdbc.query(
                sql,
                (rs, rowNum) -> new ChannelSummaryRow(
                        rs.getString("channel_id"),
                        rs.getString("platform"),
                        rs.getString("workspace_id"),
                        rs.getString("state"),
                        rs.getInt("pending_deliveries"),
                        rs.getInt("failed_deliveries"),
                        rs.getLong("gmt_modified")),
                args.toArray());
    }

    @Override
    public List<AutomationSummaryRow> listAutomationSummaries(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            long failureWindowStartMs) {
        if (workspaceIds.isEmpty()) {
            return List.of();
        }
        List<Object> args = new ArrayList<>();
        args.add(failureWindowStartMs);
        args.add(tenantId);
        args.addAll(workspaceIds);
        args.add(actorId);
        String sql = "SELECT sc.schedule_id, sc.workspace_id, sc.session_id, sc.state,"
                + " sc.is_enabled,"
                + " CASE WHEN sc.state = 'live' AND sc.blocked_reason IS NOT NULL THEN 1 ELSE 0 END AS blocked,"
                + " sc.gmt_modified,"
                + " (SELECT o.outcome FROM ma_schedule_occurrence o"
                + "   WHERE o.tenant_id = sc.tenant_id AND o.schedule_id = sc.schedule_id"
                + "   ORDER BY o.gmt_modified DESC, o.id DESC LIMIT 1) AS last_outcome,"
                + " (SELECT COUNT(*) FROM ma_schedule_occurrence o"
                + "   WHERE o.tenant_id = sc.tenant_id AND o.schedule_id = sc.schedule_id"
                + "   AND o.gmt_modified >= ?"
                + "   AND o.outcome IN ('failed', 'missed', 'unknown')) AS recent_failures"
                + " FROM ma_schedule sc"
                + " LEFT JOIN ma_session s"
                + " ON s.tenant_id = sc.tenant_id AND s.session_id = sc.session_id"
                + " WHERE sc.tenant_id = ? AND sc.workspace_id IN ("
                + placeholders(workspaceIds.size()) + ")"
                + " AND (s.session_id IS NULL OR s.owner_only = 0 OR s.owner_actor_key = ?)"
                + " ORDER BY sc.gmt_modified DESC, sc.schedule_id ASC";
        return jdbc.query(
                sql,
                (rs, rowNum) -> new AutomationSummaryRow(
                        rs.getString("schedule_id"),
                        rs.getString("workspace_id"),
                        rs.getString("session_id"),
                        rs.getString("state"),
                        "live".equals(rs.getString("state")) && rs.getInt("is_enabled") == 1,
                        rs.getInt("blocked") == 1,
                        rs.getString("last_outcome"),
                        rs.getInt("recent_failures"),
                        rs.getLong("gmt_modified")),
                args.toArray());
    }

    @Override
    public List<ClientFilesBindingRow> listActiveClientFilesBindings(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            long nowMs) {
        if (workspaceIds.isEmpty()) {
            return List.of();
        }
        List<Object> args = new ArrayList<>();
        args.add(tenantId);
        args.add(nowMs);
        args.addAll(workspaceIds);
        args.add(actorId);
        String sql = "SELECT b.session_id, s.workspace_id, b.expires_at"
                + " FROM ma_client_files_binding b"
                + " JOIN ma_session s"
                + " ON s.tenant_id = b.tenant_id AND s.session_id = b.session_id"
                + " WHERE b.tenant_id = ? AND b.state = 'active' AND b.expires_at > ?"
                + " AND s.deleted_at IS NULL AND s.retired_at IS NULL"
                + " AND s.workspace_id IN (" + placeholders(workspaceIds.size()) + ")"
                + " AND (s.owner_only = 0 OR s.owner_actor_key = ?)"
                + " ORDER BY b.expires_at DESC, b.session_id ASC";
        return jdbc.query(
                sql,
                (rs, rowNum) -> new ClientFilesBindingRow(
                        rs.getString("session_id"),
                        rs.getString("workspace_id"),
                        rs.getLong("expires_at")),
                args.toArray());
    }

    @Override
    public List<ChannelDeliveryIncidentRow> listChannelDeliveryIncidents(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            int limit) {
        if (workspaceIds.isEmpty() || limit <= 0) {
            return List.of();
        }
        List<Object> args = new ArrayList<>();
        args.add(tenantId);
        args.addAll(workspaceIds);
        args.add(actorId);
        args.add(limit);
        String sql = "SELECT d.channel_id, d.delivery_id, c.workspace_id, d.source_session_id,"
                + " d.transport_state, d.gmt_modified"
                + " FROM ma_delivery d"
                + " JOIN ma_channel_instance c"
                + " ON c.tenant_id = d.tenant_id AND c.channel_id = d.source_scope_id"
                + " LEFT JOIN ma_session s"
                + " ON s.tenant_id = d.tenant_id AND s.session_id = d.source_session_id"
                + " WHERE d.delivery_kind = 'CHANNEL' AND d.tenant_id = ?"
                + " AND c.workspace_id IN (" + placeholders(workspaceIds.size()) + ")"
                + " AND d.transport_state IN ('rejected', 'unknown')"
                + " AND (s.session_id IS NULL OR s.owner_only = 0 OR s.owner_actor_key = ?)"
                + " ORDER BY d.gmt_modified DESC, d.delivery_id ASC LIMIT ?";
        return jdbc.query(
                sql,
                (rs, rowNum) -> new ChannelDeliveryIncidentRow(
                        rs.getString("channel_id"),
                        rs.getString("delivery_id"),
                        rs.getString("workspace_id"),
                        rs.getString("source_session_id"),
                        rs.getString("transport_state"),
                        rs.getLong("gmt_modified")),
                args.toArray());
    }

    @Override
    public List<ScheduleIncidentRow> listScheduleIncidents(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            long failureWindowStartMs,
            int limit) {
        if (workspaceIds.isEmpty() || limit <= 0) {
            return List.of();
        }
        List<Object> args = new ArrayList<>();
        args.add(tenantId);
        args.add(failureWindowStartMs);
        args.addAll(workspaceIds);
        args.add(actorId);
        args.add(limit);
        String sql = "SELECT o.schedule_id, o.occurrence_key, sc.workspace_id, o.session_id,"
                + " o.outcome, o.reason, o.gmt_modified"
                + " FROM ma_schedule_occurrence o"
                + " JOIN ma_schedule sc"
                + " ON sc.tenant_id = o.tenant_id AND sc.schedule_id = o.schedule_id"
                + " LEFT JOIN ma_session s"
                + " ON s.tenant_id = o.tenant_id AND s.session_id = o.session_id"
                + " WHERE o.tenant_id = ? AND o.gmt_modified >= ?"
                + " AND o.outcome IN ('failed', 'missed', 'unknown')"
                + " AND sc.workspace_id IN (" + placeholders(workspaceIds.size()) + ")"
                + " AND (s.session_id IS NULL OR s.owner_only = 0 OR s.owner_actor_key = ?)"
                + " ORDER BY o.gmt_modified DESC, o.occurrence_key ASC LIMIT ?";
        return jdbc.query(
                sql,
                (rs, rowNum) -> new ScheduleIncidentRow(
                        rs.getString("schedule_id"),
                        rs.getString("occurrence_key"),
                        rs.getString("workspace_id"),
                        rs.getString("session_id"),
                        rs.getString("outcome"),
                        rs.getString("reason"),
                        rs.getLong("gmt_modified")),
                args.toArray());
    }

    @Override
    public Optional<ChannelTargetRow> findChannelTarget(String tenantId, String channelId) {
        List<ChannelTargetRow> rows = jdbc.query(
                "SELECT channel_id, workspace_id, state FROM ma_channel_instance"
                        + " WHERE tenant_id = ? AND channel_id = ?",
                (rs, rowNum) -> new ChannelTargetRow(
                        rs.getString("channel_id"),
                        rs.getString("workspace_id"),
                        rs.getString("state")),
                tenantId,
                channelId);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    @Override
    public Optional<ChannelDeliveryRow> findChannelDelivery(
            String tenantId,
            String channelId,
            String deliveryId) {
        List<ChannelDeliveryRow> rows = jdbc.query(
                "SELECT channel_id, delivery_id, source_session_id, segment_id,"
                        + " segment_ordinal, segment_count, transport_state, payload_json,"
                        + " claimed_at"
                        + " FROM ma_delivery"
                        + " WHERE delivery_kind = 'CHANNEL' AND tenant_id = ?"
                        + " AND source_scope_id = ? AND delivery_id = ?",
                (rs, rowNum) -> {
                    long claimed = rs.getLong("claimed_at");
                    Long claimedObj = rs.wasNull() ? null : claimed;
                    int segCount = rs.getInt("segment_count");
                    int resolvedSegCount = rs.wasNull() ? 1 : Math.max(1, segCount);
                    return new ChannelDeliveryRow(
                            rs.getString("channel_id"),
                            rs.getString("delivery_id"),
                            rs.getString("source_session_id"),
                            rs.getString("segment_id"),
                            rs.getInt("segment_ordinal"),
                            resolvedSegCount,
                            rs.getString("transport_state"),
                            rs.getString("payload_json"),
                            claimedObj);
                },
                tenantId,
                channelId,
                deliveryId);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    @Override
    public List<String> listRetryableDeliveryIds(
            String tenantId,
            String actorId,
            String channelId,
            int limit) {
        return jdbc.query(
                "SELECT d.delivery_id FROM ma_delivery d"
                        + " LEFT JOIN ma_session s"
                        + " ON s.tenant_id = d.tenant_id AND s.session_id = d.source_session_id"
                        + " WHERE d.delivery_kind = 'CHANNEL' AND d.tenant_id = ?"
                        + " AND d.source_scope_id = ?"
                        + " AND d.transport_state IN ('rejected', 'unknown')"
                        + " AND (s.session_id IS NULL OR s.owner_only = 0 OR s.owner_actor_key = ?)"
                        + " ORDER BY d.gmt_modified DESC, d.delivery_id ASC"
                        + " LIMIT ?",
                (rs, rowNum) -> rs.getString("delivery_id"),
                tenantId,
                channelId,
                actorId,
                Math.max(1, limit));
    }

    @Override
    public boolean isSessionHiddenByOwnerOnly(String tenantId, String sessionId, String actorId) {
        if (sessionId == null || sessionId.isBlank()) {
            return false;
        }
        Long count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND owner_only = 1 AND (owner_actor_key IS NULL OR owner_actor_key <> ?)",
                Long.class,
                tenantId,
                sessionId,
                actorId);
        return count != null && count > 0;
    }

    @Override
    public Optional<DeliveryRetryReceipt> findDeliveryRetryReceipt(
            String tenantId,
            String channelId,
            String idempotencyKey) {
        String receiptKey = receiptKey(tenantId, channelId, idempotencyKey);
        List<DeliveryRetryReceipt> rows = jdbc.query(
                "SELECT request_digest, result_json, state, actor_id FROM ma_request_receipt"
                        + " WHERE receipt_key = ?",
                (rs, rowNum) -> new DeliveryRetryReceipt(
                        rs.getString("request_digest"),
                        rs.getString("result_json"),
                        rs.getString("state"),
                        rs.getString("actor_id")),
                receiptKey);
        return rows.isEmpty() ? Optional.empty() : Optional.of(rows.getFirst());
    }

    @Override
    public boolean tryReserveDeliveryRetryReceipt(
            String tenantId,
            String actorId,
            String channelId,
            String idempotencyKey,
            String requestDigest,
            String resultJson,
            long nowMs) {
        String scopedKey = scopedRetryKey(idempotencyKey);
        String receiptKey = receiptKey(tenantId, channelId, idempotencyKey);
        byte[] scopeRef = ManagedIdentityRefs.receiptScopeRef(tenantId, channelId)
                .getBytes(StandardCharsets.UTF_8);
        byte[] scopeId = channelId.getBytes(StandardCharsets.UTF_8);
        String idempotencyDigest = ManagedSchemaKeys.key("idempotency", scopedKey);
        try {
            jdbc.update(
                    "INSERT INTO ma_request_receipt (receipt_key, namespace, tenant_id,"
                            + " scope_kind, scope_ref, scope_id, idempotency_key,"
                            + " idempotency_digest, request_digest, result_json, actor_id,"
                            + " operation, state, channel_id, gmt_create, gmt_modified)"
                            + " VALUES (?, 'CHANNEL_INGRESS', ?, 'CHANNEL', ?, ?, ?, ?, ?, ?, ?,"
                            + " ?, 'PENDING', ?, ?, ?)",
                    receiptKey,
                    tenantId,
                    scopeRef,
                    scopeId,
                    scopedKey,
                    idempotencyDigest,
                    requestDigest,
                    resultJson,
                    actorId,
                    RETRY_OPERATION,
                    channelId,
                    nowMs,
                    nowMs);
            return true;
        } catch (DuplicateKeyException duplicate) {
            return false;
        }
    }

    @Override
    public void completeDeliveryRetryReceipt(
            String tenantId,
            String channelId,
            String idempotencyKey,
            String resultJson,
            long nowMs) {
        String receiptKey = receiptKey(tenantId, channelId, idempotencyKey);
        jdbc.update(
                "UPDATE ma_request_receipt SET state = 'COMPLETED', result_json = ?,"
                        + " gmt_modified = ? WHERE receipt_key = ?",
                resultJson,
                nowMs,
                receiptKey);
    }

    @Override
    public boolean fillPendingDeliveryRetryReceiptResultIfAbsent(
            String tenantId,
            String actorId,
            String channelId,
            String idempotencyKey,
            String requestDigest,
            String resultJson,
            long nowMs) {
        String receiptKey = receiptKey(tenantId, channelId, idempotencyKey);
        int updated = jdbc.update(
                "UPDATE ma_request_receipt SET result_json = ?, gmt_modified = ?"
                        + " WHERE receipt_key = ? AND state = 'PENDING'"
                        + " AND result_json IS NULL AND actor_id = ? AND request_digest = ?",
                resultJson,
                nowMs,
                receiptKey,
                actorId,
                requestDigest);
        return updated > 0;
    }

    @Override
    public void deletePendingDeliveryRetryReceipt(
            String tenantId,
            String channelId,
            String idempotencyKey) {
        String receiptKey = receiptKey(tenantId, channelId, idempotencyKey);
        jdbc.update(
                "DELETE FROM ma_request_receipt WHERE receipt_key = ? AND state = 'PENDING'"
                        + " AND result_json IS NULL",
                receiptKey);
    }

    @Override
    public String enqueuePlannedDeliveryRetry(
            String tenantId,
            ChannelDeliveryRow original,
            String resentDeliveryId,
            long nowMs) {
        String payload = original.payloadJson() == null || original.payloadJson().isBlank()
                ? "{}" : original.payloadJson();
        String segmentId = original.segmentId() == null || original.segmentId().isBlank()
                ? original.deliveryId() : original.segmentId();
        try {
            jdbc.update(
                    "INSERT INTO ma_delivery (delivery_kind, tenant_id, channel_id, delivery_id,"
                            + " source_session_id, source_scope_id, segment_id, segment_ordinal,"
                            + " segment_count, payload_json, transport_state, reception_state,"
                            + " consumption_state, claim_generation, attempt_count, available_at,"
                            + " gmt_create, gmt_modified)"
                            + " VALUES ('CHANNEL', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned',"
                            + " 'NOT_APPLICABLE', 'NOT_APPLICABLE', 0, 0, ?, ?, ?)",
                    tenantId,
                    original.channelId(),
                    resentDeliveryId,
                    original.sourceSessionId(),
                    original.channelId(),
                    segmentId,
                    original.segmentOrdinal(),
                    Math.max(1, original.segmentCount()),
                    payload,
                    nowMs,
                    nowMs,
                    nowMs);
        } catch (DuplicateKeyException duplicate) {
            Integer existing = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_delivery WHERE delivery_kind = 'CHANNEL'"
                            + " AND tenant_id = ? AND source_scope_id = ? AND delivery_id = ?",
                    Integer.class, tenantId, original.channelId(), resentDeliveryId);
            if (existing == null || existing == 0) {
                throw duplicate;
            }
        }
        return resentDeliveryId;
    }

    @Override
    public long latestHarnessContractGeneration() {
        Long generation = jdbc.queryForObject(
                "SELECT COALESCE(MAX(generation), 0) FROM ma_harness_contract",
                Long.class);
        return generation == null ? 0L : generation;
    }

    private long queryLong(String sql, Object... args) {
        Long value = jdbc.queryForObject(sql, Long.class, args);
        return value == null ? 0L : value;
    }

    private static int bindingStatePriority(String state) {
        if (state == null) {
            return 0;
        }
        return switch (state) {
            case "READY" -> 6;
            case "PROVISIONING" -> 5;
            case "DRAINING" -> 4;
            case "RECOVERY_BLOCKED", "OPERATOR_RECOVERY", "LOST" -> 3;
            case "FAILED" -> 2;
            case "RELEASED" -> 1;
            default -> 0;
        };
    }

    private static String placeholders(int count) {
        return String.join(", ", Collections.nCopies(count, "?"));
    }

    private static String scopedRetryKey(String idempotencyKey) {
        String candidate = RETRY_KEY_PREFIX + idempotencyKey;
        if (candidate.length() <= 128) {
            return candidate;
        }
        return RETRY_KEY_PREFIX + ManagedSchemaKeys.key("retry-key", idempotencyKey);
    }

    private static String receiptKey(String tenantId, String channelId, String idempotencyKey) {
        return ManagedSchemaKeys.receiptKey(
                ReceiptNamespace.CHANNEL_INGRESS,
                tenantId,
                ReceiptScope.CHANNEL,
                channelId,
                scopedRetryKey(idempotencyKey));
    }
}
