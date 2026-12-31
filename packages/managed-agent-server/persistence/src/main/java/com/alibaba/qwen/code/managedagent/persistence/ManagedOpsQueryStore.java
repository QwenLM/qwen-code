package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.ClusterStoreSummary;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessBootSummary;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessContractSummary;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessFleetSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessRequestQueueSummary;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.QueuesSummarySnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RecoveryBindingItem;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RecoveryCleanupRetryItem;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RecoveryInboxSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RecoveryStorageFenceItem;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.RuntimeWorkSnapshot;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantTopEntry;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsQueryPort;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/** Read-only JDBC aggregation store for internal platform fleet operations views. */
@Repository
@Transactional(transactionManager = "managedAgentTransactionManager",
        isolation = Isolation.READ_COMMITTED, readOnly = true)
public class ManagedOpsQueryStore implements ManagedOpsQueryPort {
    private static final String NOW = ManagedSchemaTime.SQL_NOW;
    private static final String SETTLED_OPERATION_STATES =
            "('COMPLETED', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'CONFIRMED', 'EXPIRED')";
    private static final long FIFTEEN_MINUTES_MS = 15L * 60_000L;
    private static final long TWENTY_FOUR_HOURS_MS = 24L * 3_600_000L;
    private static final int TOP_TENANT_CANDIDATE_LIMIT = 200;

    private final JdbcTemplate jdbc;

    public ManagedOpsQueryStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = Objects.requireNonNull(jdbc, "jdbc");
    }

    @Override
    public ClusterStoreSummary queryClusterStoreSummary() {
        long now = databaseNow();
        long activeSessions = count("SELECT COUNT(*) FROM ma_session"
                + " WHERE deleted_at IS NULL AND retired_at IS NULL AND status = 'ACTIVE'");
        long activeTurns = count("SELECT COUNT(*) FROM ma_turn"
                + " WHERE status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')");
        long activeRuntimes = count("SELECT COUNT(*) FROM ma_runtime_binding"
                + " WHERE binding_state IN ('PROVISIONING', 'READY', 'DRAINING')");
        long activeAcp = count("SELECT COUNT(*) FROM ma_acp_connection"
                + " WHERE closed_at IS NULL AND expires_at > ?", now);
        long drainingHarnesses = count("SELECT COUNT(*) FROM ma_ops_harness_drain"
                + " WHERE is_draining = 1");
        long activeThrottles = count("SELECT COUNT(*) FROM ma_ops_tenant_throttle"
                + " WHERE max_active_turns IS NOT NULL"
                + " AND (expires_at IS NULL OR expires_at > ?)", now);
        long recoveryBindings = count("SELECT COUNT(*) FROM ma_runtime_binding"
                + " WHERE binding_state IN ('RECOVERY_BLOCKED', 'LOST', 'OPERATOR_RECOVERY')");
        long fencedStorages = count("SELECT COUNT(*) FROM ma_storage_owner"
                + " WHERE maintenance_id IS NOT NULL OR mount_state <> 'READY'");
        long cleanupRetries = count("SELECT COUNT(*) FROM ma_hosted_cleanup_retry");
        long pendingOps = count("SELECT COUNT(*) FROM ma_operation"
                + " WHERE state NOT IN " + SETTLED_OPERATION_STATES);
        long expiredLeaseOps = count("SELECT COUNT(*) FROM ma_operation"
                + " WHERE state NOT IN " + SETTLED_OPERATION_STATES
                + " AND claim_until IS NOT NULL AND claim_until <= ?", now);
        long deadLetterDeliveries = count("SELECT COUNT(*) FROM ma_delivery"
                + " WHERE transport_state IN ('rejected', 'unknown', 'orphaned', 'failed')");
        return new ClusterStoreSummary(
                now,
                activeSessions,
                activeTurns,
                activeRuntimes,
                activeAcp,
                drainingHarnesses,
                activeThrottles,
                recoveryBindings + fencedStorages + cleanupRetries,
                pendingOps,
                expiredLeaseOps,
                deadLetterDeliveries);
    }

    @Override
    public HarnessFleetSnapshot queryHarnessFleet() {
        long now = databaseNow();
        Map<String, DrainRow> drains = queryDrains();
        Map<String, Long> heldByBoot = queryCountsByKey(
                "SELECT harness_owner_boot_id, COUNT(*) FROM ma_session"
                        + " WHERE deleted_at IS NULL AND retired_at IS NULL"
                        + " AND harness_owner_boot_id IS NOT NULL"
                        + " AND harness_placement_state IN ('ACTIVE', 'QUIESCING')"
                        + " GROUP BY harness_owner_boot_id");
        Map<String, Map<String, Long>> requestsByBoot = new HashMap<>();
        long totalPending = 0L;
        long totalDelivered = 0L;
        long totalExpired = 0L;
        List<Map<String, Object>> reqRows = jdbc.queryForList(
                "SELECT holder_boot_id, state, COUNT(*) AS cnt FROM ma_harness_request"
                        + " WHERE state IN ('PENDING', 'DELIVERED', 'EXPIRED')"
                        + " GROUP BY holder_boot_id, state");
        for (Map<String, Object> row : reqRows) {
            String state = text(row.get("state"));
            long cnt = longValue(row.get("cnt"));
            if ("PENDING".equals(state)) {
                totalPending += cnt;
            } else if ("DELIVERED".equals(state)) {
                totalDelivered += cnt;
            } else if ("EXPIRED".equals(state)) {
                totalExpired += cnt;
            }
            String bootId = text(row.get("holder_boot_id"));
            if (bootId != null) {
                requestsByBoot.computeIfAbsent(bootId, ignored -> new HashMap<>())
                        .put(state, cnt);
            }
        }
        Set<String> seenInstances = new HashSet<>();
        List<HarnessBootSummary> instances = new ArrayList<>(jdbc.query(
                "SELECT boot_id, instance_id, lease_epoch, lease_until"
                        + " FROM ma_harness_boot ORDER BY instance_id, boot_id",
                (rs, idx) -> {
                    String bootId = rs.getString("boot_id");
                    String instanceId = rs.getString("instance_id");
                    seenInstances.add(instanceId);
                    long leaseEpoch = rs.getLong("lease_epoch");
                    long leaseUntil = rs.getLong("lease_until");
                    long remainingSec = Math.max(0L, (leaseUntil - now) / 1000L);
                    DrainRow drain = drains.get(instanceId);
                    Map<String, Long> req = requestsByBoot.getOrDefault(bootId, Map.of());
                    return new HarnessBootSummary(
                            instanceId,
                            bootId,
                            leaseEpoch,
                            leaseUntil,
                            remainingSec,
                            leaseUntil > now,
                            drain != null && drain.draining(),
                            drain == null ? null : drain.reason(),
                            drain == null ? null : drain.updatedAtMs(),
                            heldByBoot.getOrDefault(bootId, 0L),
                            req.getOrDefault("PENDING", 0L),
                            req.getOrDefault("DELIVERED", 0L),
                            req.getOrDefault("EXPIRED", 0L));
                }));
        drains.entrySet().stream()
                .filter(entry -> entry.getValue().draining() && !seenInstances.contains(entry.getKey()))
                .sorted(Map.Entry.comparingByKey())
                .forEach(entry -> instances.add(new HarnessBootSummary(
                        entry.getKey(),
                        null,
                        0L,
                        0L,
                        0L,
                        false,
                        true,
                        entry.getValue().reason(),
                        entry.getValue().updatedAtMs(),
                        0L,
                        0L,
                        0L,
                        0L)));
        List<HarnessContractSummary> contracts = jdbc.query(
                "SELECT capability_digest, contract_hash, generation, lease_until, gmt_modified"
                        + " FROM ma_harness_contract ORDER BY capability_digest",
                (rs, idx) -> {
                    long leaseUntil = rs.getLong("lease_until");
                    return new HarnessContractSummary(
                            rs.getString("capability_digest"),
                            rs.getString("contract_hash"),
                            rs.getLong("generation"),
                            leaseUntil,
                            leaseUntil > now,
                            rs.getLong("gmt_modified"));
                });
        return new HarnessFleetSnapshot(
                now,
                List.copyOf(instances),
                List.copyOf(contracts),
                new HarnessRequestQueueSummary(totalPending, totalDelivered, totalExpired));
    }

    @Override
    public RecoveryInboxSnapshot queryRecoveryInbox(String cursor, int limit) {
        long now = databaseNow();
        Map<String, Map<String, Long>> byProvisioner = new LinkedHashMap<>();
        jdbc.query(
                "SELECT provisioner_kind, binding_state, COUNT(*) AS cnt"
                        + " FROM ma_runtime_binding"
                        + " GROUP BY provisioner_kind, binding_state"
                        + " ORDER BY provisioner_kind, binding_state",
                rs -> {
                    String kind = rs.getString("provisioner_kind");
                    String state = rs.getString("binding_state");
                    long cnt = rs.getLong("cnt");
                    byProvisioner.computeIfAbsent(kind, ignored -> new LinkedHashMap<>())
                            .put(state, cnt);
                });
        String afterBindingId = cursor == null ? "" : cursor;
        List<RecoveryBindingItem> fetched = jdbc.query(
                "SELECT binding_id, tenant_id, workspace_id, provisioner_kind, binding_state,"
                        + " storage_id, runtime_generation, is_drain_requested,"
                        + " last_health_at, last_active_at"
                        + " FROM ma_runtime_binding"
                        + " WHERE binding_state IN ('RECOVERY_BLOCKED', 'LOST', 'OPERATOR_RECOVERY')"
                        + " AND binding_id > ?"
                        + " ORDER BY binding_id ASC LIMIT ?",
                (rs, idx) -> new RecoveryBindingItem(
                        rs.getString("binding_id"),
                        rs.getString("tenant_id"),
                        rs.getString("workspace_id"),
                        rs.getString("provisioner_kind"),
                        rs.getString("binding_state"),
                        rs.getString("storage_id"),
                        rs.getLong("runtime_generation"),
                        rs.getInt("is_drain_requested") != 0,
                        nullableLong(rs.getObject("last_health_at")),
                        rs.getLong("last_active_at")),
                afterBindingId,
                limit + 1);
        String nextCursor = null;
        List<RecoveryBindingItem> bindings = fetched;
        if (fetched.size() > limit) {
            bindings = fetched.subList(0, limit);
            nextCursor = bindings.getLast().bindingId();
        }
        List<RecoveryStorageFenceItem> fences = jdbc.query(
                "SELECT tenant_id, storage_id, storage_kind, mount_state, maintenance_id, member_count"
                        + " FROM ma_storage_owner"
                        + " WHERE maintenance_id IS NOT NULL OR mount_state <> 'READY'"
                        + " ORDER BY id ASC LIMIT ?",
                (rs, idx) -> new RecoveryStorageFenceItem(
                        rs.getString("tenant_id"),
                        rs.getString("storage_id"),
                        rs.getString("storage_kind"),
                        rs.getString("mount_state"),
                        rs.getString("maintenance_id"),
                        rs.getLong("member_count")),
                limit);
        List<RecoveryCleanupRetryItem> retries = jdbc.query(
                "SELECT tenant_id, session_id, owner_ref, failure_count, claim_lease_until, gmt_modified"
                        + " FROM ma_hosted_cleanup_retry"
                        + " ORDER BY failure_count DESC, gmt_modified DESC, id ASC LIMIT ?",
                (rs, idx) -> new RecoveryCleanupRetryItem(
                        rs.getString("tenant_id"),
                        rs.getString("session_id"),
                        text(rs.getObject("owner_ref")),
                        rs.getInt("failure_count"),
                        rs.getLong("claim_lease_until"),
                        rs.getLong("gmt_modified")),
                limit);
        return new RecoveryInboxSnapshot(
                now,
                copyNestedCounts(byProvisioner),
                List.copyOf(bindings),
                List.copyOf(fences),
                List.copyOf(retries),
                nextCursor);
    }

    @Override
    public List<TenantTopEntry> queryTopTenants(String sortBy, int limit) {
        long now = databaseNow();
        long since15m = Math.max(0L, now - FIFTEEN_MINUTES_MS);
        Map<String, TenantAccumulator> tenants = new HashMap<>();
        accumulate(tenants,
                "SELECT tenant_id, COUNT(*) AS metric FROM ma_turn"
                        + " WHERE status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')"
                        + " GROUP BY tenant_id ORDER BY metric DESC LIMIT ?",
                (acc, v) -> acc.activeTurns = v,
                TOP_TENANT_CANDIDATE_LIMIT);
        accumulate(tenants,
                "SELECT tenant_id, COUNT(*) AS metric FROM ma_runtime_binding"
                        + " WHERE binding_state IN ('PROVISIONING', 'READY', 'DRAINING')"
                        + " GROUP BY tenant_id ORDER BY metric DESC LIMIT ?",
                (acc, v) -> acc.activeRuntimes = v,
                TOP_TENANT_CANDIDATE_LIMIT);
        accumulate(tenants,
                "SELECT tenant_id, COUNT(*) AS metric FROM ma_acp_connection"
                        + " WHERE closed_at IS NULL AND expires_at > ?"
                        + " GROUP BY tenant_id ORDER BY metric DESC LIMIT ?",
                (acc, v) -> acc.activeStreams = v,
                now, TOP_TENANT_CANDIDATE_LIMIT);
        accumulate(tenants,
                "SELECT tenant_id, COALESCE(SUM(capture_used_bytes + producer_used_bytes + admission_used_bytes), 0)"
                        + " AS metric FROM ma_output_capture"
                        + " WHERE retention_state <> 'COLLECTED'"
                        + " GROUP BY tenant_id ORDER BY metric DESC LIMIT ?",
                (acc, v) -> acc.outputCaptureBytes = v,
                TOP_TENANT_CANDIDATE_LIMIT);
        accumulate(tenants,
                "SELECT tenant_id, COALESCE(SUM(retry_count), 0) AS metric FROM ma_turn"
                        + " WHERE retry_count > 0 AND gmt_modified >= ?"
                        + " GROUP BY tenant_id ORDER BY metric DESC LIMIT ?",
                (acc, v) -> acc.dispatchRetries15m = v,
                since15m, TOP_TENANT_CANDIDATE_LIMIT);
        Map<String, ThrottleRow> throttles = queryActiveThrottles(now);
        for (String tenantId : throttles.keySet()) {
            tenants.computeIfAbsent(tenantId, TenantAccumulator::new);
        }
        List<TenantTopEntry> entries = new ArrayList<>(tenants.size());
        for (TenantAccumulator acc : tenants.values()) {
            ThrottleRow throttle = throttles.get(acc.tenantId);
            entries.add(new TenantTopEntry(
                    acc.tenantId,
                    acc.activeTurns,
                    acc.activeRuntimes,
                    acc.activeStreams,
                    acc.outputCaptureBytes,
                    acc.dispatchRetries15m,
                    throttle != null,
                    throttle == null ? null : throttle.maxActiveTurns(),
                    throttle == null ? null : throttle.expiresAtMs()));
        }
        entries.sort(comparatorFor(sortBy));
        if (entries.size() > limit) {
            return List.copyOf(entries.subList(0, limit));
        }
        return List.copyOf(entries);
    }

    @Override
    public RuntimeWorkSnapshot queryRuntimeWork(String provisionRequestId) {
        // The request id is the binding id and its generation, and only the binding id has an index.
        int generation = provisionRequestId.lastIndexOf(':');
        String bindingId = generation < 0 ? provisionRequestId : provisionRequestId.substring(0, generation);
        long now = databaseNow();
        return jdbc.query("SELECT COUNT(e.id), COALESCE(SUM(CASE WHEN e.execution_call_id LIKE '%:process'"
                        + " THEN 1 ELSE 0 END), 0) FROM ma_runtime_binding b LEFT JOIN ma_tool_execution e"
                        + " ON e.binding_id = b.binding_id AND e.runtime_generation = b.runtime_generation"
                        + " AND e.execution_state NOT IN ('SETTLED', 'ABANDONED')"
                        + " WHERE b.binding_id = ? AND b.provision_request_id = ? GROUP BY b.id",
                rows -> {
                    if (!rows.next()) {
                        return null;
                    }
                    long background = rows.getLong(2);
                    return new RuntimeWorkSnapshot(
                            now, provisionRequestId, rows.getLong(1) - background, background);
                }, bindingId, provisionRequestId);
    }

    @Override
    public QueuesSummarySnapshot queryQueuesSummary() {
        long now = databaseNow();
        long since24h = Math.max(0L, now - TWENTY_FOUR_HOURS_MS);
        Map<String, Long> opsByState = queryCountsByKey(
                "SELECT state, COUNT(*) FROM ma_operation GROUP BY state ORDER BY state");
        Map<String, Long> pendingByKind = queryCountsByKey(
                "SELECT operation_kind, COUNT(*) FROM ma_operation"
                        + " WHERE state NOT IN " + SETTLED_OPERATION_STATES
                        + " GROUP BY operation_kind ORDER BY operation_kind");
        long pendingOps = count("SELECT COUNT(*) FROM ma_operation"
                + " WHERE state NOT IN " + SETTLED_OPERATION_STATES);
        long expiredLeaseOps = count("SELECT COUNT(*) FROM ma_operation"
                + " WHERE state NOT IN " + SETTLED_OPERATION_STATES
                + " AND claim_until IS NOT NULL AND claim_until <= ?", now);
        long activeSchedules = count("SELECT COUNT(*) FROM ma_schedule"
                + " WHERE state = 'live' AND is_enabled = 1");
        long pausedSchedules = count("SELECT COUNT(*) FROM ma_schedule"
                + " WHERE state = 'live' AND is_enabled = 0");
        long blockedSchedules = count("SELECT COUNT(*) FROM ma_schedule"
                + " WHERE state = 'live' AND blocked_reason IS NOT NULL");
        long dueSchedules = count("SELECT COUNT(*) FROM ma_schedule"
                + " WHERE state = 'live' AND is_enabled = 1"
                + " AND (lease_until IS NULL OR lease_until <= ?)", now);
        long failedOccurrences = count("SELECT COUNT(*) FROM ma_schedule_occurrence"
                + " WHERE outcome IN ('missed', 'unknown') AND gmt_create >= ?", since24h);
        long pendingDeliveries = count("SELECT COUNT(*) FROM ma_delivery"
                + " WHERE transport_state IN ('planned', 'sending', 'relaying', 'partial')");
        long deadLetterDeliveries = count("SELECT COUNT(*) FROM ma_delivery"
                + " WHERE transport_state IN ('rejected', 'unknown', 'orphaned', 'failed')");
        Map<String, Long> deadLetterByKind = queryCountsByKey(
                "SELECT delivery_kind, COUNT(*) FROM ma_delivery"
                        + " WHERE transport_state IN ('rejected', 'unknown', 'orphaned', 'failed')"
                        + " GROUP BY delivery_kind ORDER BY delivery_kind");
        long[] journalLag = queryJournalLag();
        return new QueuesSummarySnapshot(
                now,
                Map.copyOf(opsByState),
                Map.copyOf(pendingByKind),
                pendingOps,
                expiredLeaseOps,
                activeSchedules,
                pausedSchedules,
                blockedSchedules,
                dueSchedules,
                failedOccurrences,
                pendingDeliveries,
                deadLetterDeliveries,
                Map.copyOf(deadLetterByKind),
                journalLag[0],
                journalLag[1],
                List.of());
    }

    private long[] queryJournalLag() {
        List<long[]> rows = jdbc.query(
                "SELECT COUNT(*) AS lag_sessions,"
                        + " COALESCE(MAX(journal_revision - packed_through_revision), 0) AS max_lag"
                        + " FROM ma_session_head"
                        + " WHERE head_kind = 'MANAGED_SESSION'"
                        + " AND journal_revision > packed_through_revision",
                (rs, idx) -> new long[] {rs.getLong("lag_sessions"), rs.getLong("max_lag")});
        return rows.isEmpty() ? new long[] {0L, 0L} : rows.getFirst();
    }

    private Map<String, DrainRow> queryDrains() {
        Map<String, DrainRow> result = new HashMap<>();
        jdbc.query("SELECT instance_id, is_draining, reason, gmt_modified FROM ma_ops_harness_drain",
                rs -> {
                    result.put(rs.getString("instance_id"), new DrainRow(
                            rs.getInt("is_draining") != 0,
                            rs.getString("reason"),
                            rs.getLong("gmt_modified")));
                });
        return result;
    }

    private Map<String, ThrottleRow> queryActiveThrottles(long now) {
        Map<String, ThrottleRow> result = new HashMap<>();
        jdbc.query("SELECT tenant_id, max_active_turns, expires_at FROM ma_ops_tenant_throttle"
                        + " WHERE max_active_turns IS NOT NULL"
                        + " AND (expires_at IS NULL OR expires_at > ?)",
                rs -> {
                    result.put(rs.getString("tenant_id"), new ThrottleRow(
                            rs.getInt("max_active_turns"),
                            nullableLong(rs.getObject("expires_at"))));
                },
                now);
        return result;
    }

    private void accumulate(Map<String, TenantAccumulator> tenants, String sql,
            MetricSetter setter, Object... args) {
        jdbc.query(sql, rs -> {
            String tenantId = rs.getString("tenant_id");
            if (tenantId != null) {
                TenantAccumulator acc = tenants.computeIfAbsent(tenantId, TenantAccumulator::new);
                setter.apply(acc, rs.getLong("metric"));
            }
        }, args);
    }

    private Map<String, Long> queryCountsByKey(String sql, Object... args) {
        Map<String, Long> result = new LinkedHashMap<>();
        jdbc.query(sql, rs -> {
            String key = rs.getString(1);
            if (key != null) {
                result.put(key, rs.getLong(2));
            }
        }, args);
        return result;
    }

    private long count(String sql, Object... args) {
        Long value = jdbc.queryForObject(sql, Long.class, args);
        return value == null ? 0L : value;
    }

    private long databaseNow() {
        Long now = jdbc.queryForObject("SELECT " + NOW, Long.class);
        return now == null ? System.currentTimeMillis() : now;
    }

    private static Comparator<TenantTopEntry> comparatorFor(String sortBy) {
        Comparator<TenantTopEntry> primary = switch (sortBy) {
            case "runtimes" -> Comparator.comparingLong(TenantTopEntry::activeRuntimes).reversed();
            case "streams" -> Comparator.comparingLong(TenantTopEntry::activeStreams).reversed();
            case "storage" -> Comparator.comparingLong(TenantTopEntry::outputCaptureBytes).reversed();
            case "retries" -> Comparator.comparingLong(TenantTopEntry::dispatchRetries15m).reversed();
            default -> Comparator.comparingLong(TenantTopEntry::activeTurns).reversed();
        };
        return primary
                .thenComparing(Comparator.comparingLong(TenantTopEntry::activeTurns).reversed())
                .thenComparing(TenantTopEntry::tenantId);
    }

    private static Map<String, Map<String, Long>> copyNestedCounts(
            Map<String, Map<String, Long>> source) {
        Map<String, Map<String, Long>> copy = new LinkedHashMap<>();
        for (var entry : source.entrySet()) {
            copy.put(entry.getKey(), Map.copyOf(entry.getValue()));
        }
        return Map.copyOf(copy);
    }

    private static String text(Object value) {
        if (value == null) {
            return null;
        }
        if (value instanceof byte[] bytes) {
            return new String(bytes, StandardCharsets.UTF_8);
        }
        return value.toString();
    }

    private static long longValue(Object value) {
        return value instanceof Number number ? number.longValue() : 0L;
    }

    private static Long nullableLong(Object value) {
        return value instanceof Number number ? number.longValue() : null;
    }

    @FunctionalInterface
    private interface MetricSetter {
        void apply(TenantAccumulator accumulator, long value);
    }

    private record DrainRow(boolean draining, String reason, long updatedAtMs) {
    }

    private record ThrottleRow(int maxActiveTurns, Long expiresAtMs) {
    }

    private static final class TenantAccumulator {
        final String tenantId;
        long activeTurns;
        long activeRuntimes;
        long activeStreams;
        long outputCaptureBytes;
        long dispatchRetries15m;

        private TenantAccumulator(String tenantId) {
            this.tenantId = tenantId;
        }
    }
}
