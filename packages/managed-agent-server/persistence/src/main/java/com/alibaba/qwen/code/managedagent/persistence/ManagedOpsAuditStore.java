package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsAuditPort;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessDrainCommand;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessDrainResult;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.OpsAuditRecord;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantThrottleCommand;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantThrottleResult;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Supplier;

/**
 * Persists audited platform operator mutations into {@code ma_ops_audit_log} and the
 * dedicated {@code ma_ops_harness_drain} / {@code ma_ops_tenant_throttle} state tables.
 */
@Repository
@Transactional(transactionManager = "managedAgentTransactionManager",
        isolation = Isolation.READ_COMMITTED)
public class ManagedOpsAuditStore implements ManagedOpsAuditPort {
    private static final String NOW = ManagedSchemaTime.SQL_NOW;
    private final JdbcTemplate jdbc;
    private final ObjectMapper objectMapper;

    public ManagedOpsAuditStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper objectMapper) {
        this.jdbc = Objects.requireNonNull(jdbc, "jdbc");
        this.objectMapper = Objects.requireNonNull(objectMapper, "objectMapper");
    }

    @Override
    public HarnessDrainResult recordHarnessDrain(HarnessDrainCommand command) {
        Optional<StoredAudit> existing = findAuditByIdempotency(
                ManagedOpsModels.ACTION_HARNESS_DRAIN,
                ManagedOpsModels.SCOPE_HARNESS,
                command.instanceId(),
                command.idempotencyKey());
        if (existing.isPresent()) {
            return replayDrain(existing.get(), command.requestDigest());
        }
        long now = databaseNow();
        String auditId = "ops_" + UUID.randomUUID().toString().replace("-", "");
        HarnessDrainResult fresh = new HarnessDrainResult(
                auditId,
                command.instanceId(),
                command.draining(),
                command.reason(),
                command.operatorPrincipal(),
                now,
                false);
        String resultJson = serialize(fresh);
        try {
            jdbc.update("INSERT INTO ma_ops_audit_log"
                            + " (audit_id, operator_principal, action_kind, target_scope, target_id,"
                            + " idempotency_key, request_digest, reason, outcome, result_json, gmt_create)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    auditId,
                    command.operatorPrincipal(),
                    ManagedOpsModels.ACTION_HARNESS_DRAIN,
                    ManagedOpsModels.SCOPE_HARNESS,
                    command.instanceId(),
                    command.idempotencyKey(),
                    command.requestDigest(),
                    command.reason(),
                    ManagedOpsModels.OUTCOME_APPLIED,
                    resultJson,
                    now);
        } catch (DuplicateKeyException race) {
            StoredAudit winner = findAuditByIdempotency(
                    ManagedOpsModels.ACTION_HARNESS_DRAIN,
                    ManagedOpsModels.SCOPE_HARNESS,
                    command.instanceId(),
                    command.idempotencyKey())
                    .orElseThrow(() -> race);
            return replayDrain(winner, command.requestDigest());
        }
        jdbc.update("INSERT INTO ma_ops_harness_drain"
                        + " (instance_id, is_draining, reason, operator_principal, last_audit_id,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?)"
                        + " ON DUPLICATE KEY UPDATE is_draining = VALUES(is_draining),"
                        + " reason = VALUES(reason),"
                        + " operator_principal = VALUES(operator_principal),"
                        + " last_audit_id = VALUES(last_audit_id),"
                        + " gmt_modified = VALUES(gmt_modified)",
                command.instanceId(),
                command.draining() ? 1 : 0,
                command.reason(),
                command.operatorPrincipal(),
                auditId,
                now,
                now);
        return fresh;
    }

    @Override
    public TenantThrottleResult recordTenantThrottle(TenantThrottleCommand command) {
        Optional<StoredAudit> existing = findAuditByIdempotency(
                ManagedOpsModels.ACTION_TENANT_THROTTLE,
                ManagedOpsModels.SCOPE_TENANT,
                command.tenantId(),
                command.idempotencyKey());
        if (existing.isPresent()) {
            return replayThrottle(existing.get(), command.requestDigest());
        }
        long now = databaseNow();
        if (command.maxActiveTurns() != null && command.expiresAtMs() != null
                && command.expiresAtMs() <= now) {
            throw new ManagedAgentException(400, "invalid_request",
                    "expiresAt must be in the future.");
        }
        String auditId = "ops_" + UUID.randomUUID().toString().replace("-", "");
        boolean active = command.maxActiveTurns() != null;
        TenantThrottleResult fresh = new TenantThrottleResult(
                auditId,
                command.tenantId(),
                active,
                command.maxActiveTurns(),
                command.expiresAtMs(),
                command.reason(),
                command.operatorPrincipal(),
                now,
                false);
        String resultJson = serialize(fresh);
        try {
            jdbc.update("INSERT INTO ma_ops_audit_log"
                            + " (audit_id, operator_principal, action_kind, target_scope, target_id,"
                            + " idempotency_key, request_digest, reason, outcome, result_json, gmt_create)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    auditId,
                    command.operatorPrincipal(),
                    ManagedOpsModels.ACTION_TENANT_THROTTLE,
                    ManagedOpsModels.SCOPE_TENANT,
                    command.tenantId(),
                    command.idempotencyKey(),
                    command.requestDigest(),
                    command.reason(),
                    ManagedOpsModels.OUTCOME_APPLIED,
                    resultJson,
                    now);
        } catch (DuplicateKeyException race) {
            StoredAudit winner = findAuditByIdempotency(
                    ManagedOpsModels.ACTION_TENANT_THROTTLE,
                    ManagedOpsModels.SCOPE_TENANT,
                    command.tenantId(),
                    command.idempotencyKey())
                    .orElseThrow(() -> race);
            return replayThrottle(winner, command.requestDigest());
        }
        jdbc.update("INSERT INTO ma_ops_tenant_throttle"
                        + " (tenant_id, max_active_turns, expires_at, reason, operator_principal,"
                        + " last_audit_id, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
                        + " ON DUPLICATE KEY UPDATE max_active_turns = VALUES(max_active_turns),"
                        + " expires_at = VALUES(expires_at),"
                        + " reason = VALUES(reason),"
                        + " operator_principal = VALUES(operator_principal),"
                        + " last_audit_id = VALUES(last_audit_id),"
                        + " gmt_modified = VALUES(gmt_modified)",
                command.tenantId(),
                command.maxActiveTurns(),
                command.expiresAtMs(),
                command.reason(),
                command.operatorPrincipal(),
                auditId,
                now,
                now);
        return fresh;
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager",
            isolation = Isolation.READ_COMMITTED, readOnly = true)
    public List<OpsAuditRecord> listRecentAuditLogs(int limit) {
        return jdbc.query(
                "SELECT audit_id, operator_principal, action_kind, target_scope, target_id,"
                        + " reason, outcome, gmt_create"
                        + " FROM ma_ops_audit_log ORDER BY gmt_create DESC, id DESC LIMIT ?",
                (rs, idx) -> new OpsAuditRecord(
                        rs.getString("audit_id"),
                        rs.getString("operator_principal"),
                        rs.getString("action_kind"),
                        rs.getString("target_scope"),
                        rs.getString("target_id"),
                        rs.getString("reason"),
                        rs.getString("outcome"),
                        rs.getLong("gmt_create")),
                limit);
    }

    @Override
    public boolean isHarnessDraining(String instanceId) {
        if (instanceId == null || instanceId.isBlank()) {
            return false;
        }
        List<Integer> rows = jdbc.queryForList(
                "SELECT is_draining FROM ma_ops_harness_drain WHERE instance_id = ?",
                Integer.class,
                instanceId);
        return !rows.isEmpty() && rows.getFirst() != null && rows.getFirst() == 1;
    }

    @Override
    public Optional<Integer> findActiveTenantThrottleCap(String tenantId) {
        if (tenantId == null || tenantId.isBlank()) {
            return Optional.empty();
        }
        List<Integer> rows = jdbc.queryForList(
                "SELECT max_active_turns FROM ma_ops_tenant_throttle"
                        + " WHERE tenant_id = ? AND max_active_turns IS NOT NULL"
                        + " AND (expires_at IS NULL OR expires_at > " + NOW + ")",
                Integer.class,
                tenantId);
        if (rows.isEmpty() || rows.getFirst() == null) {
            return Optional.empty();
        }
        return Optional.of(rows.getFirst());
    }

    @Override
    public int countActiveTurnsForTenant(String tenantId) {
        if (tenantId == null || tenantId.isBlank()) {
            return 0;
        }
        Integer count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ?"
                        + " AND status IN ('ACCEPTED', 'RUNNING', 'CANCELLING', 'RECOVERY_BLOCKED')",
                Integer.class,
                tenantId);
        return count == null ? 0 : count;
    }

    /**
     * Serializes fresh Turn admission for a throttled tenant inside the caller's
     * active transaction by locking the tenant's throttle row before any plain SELECT
     * creates an InnoDB ReadView, then enforcing {@code active <= cap} after insert so
     * replays remain unaffected and over-cap admissions roll back cleanly.
     */
    static Admission admitTurnUnderTenantThrottle(
            JdbcTemplate jdbc,
            String tenantId,
            Supplier<Admission> insertAction) {
        Integer cap = lockActiveTenantThrottleCap(jdbc, tenantId);
        Admission admission = insertAction.get();
        if (cap != null && !admission.replayed() && admission.turnId() != null) {
            Integer active = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ?"
                            + " AND status IN ('ACCEPTED', 'RUNNING', 'CANCELLING', 'RECOVERY_BLOCKED')",
                    Integer.class,
                    tenantId);
            if (active != null && active > cap) {
                throw new ManagedAgentException(
                        429,
                        "tenant_throttled",
                        "Tenant active Turn admission is temporarily throttled by platform operations.");
            }
        }
        return admission;
    }

    static Admission admitSessionCreation(
            JdbcTemplate jdbc, String tenantId, List<?> input, Supplier<Admission> insertAction) {
        if (input == null || input.isEmpty()) {
            return insertAction.get();
        }
        return admitTurnUnderTenantThrottle(jdbc, tenantId, insertAction);
    }

    private static Integer lockActiveTenantThrottleCap(JdbcTemplate jdbc, String tenantId) {
        if (tenantId == null || tenantId.isBlank()) {
            return null;
        }
        List<ThrottleLockRow> rows = jdbc.query(
                "SELECT max_active_turns, expires_at, " + NOW + " AS db_now"
                        + " FROM ma_ops_tenant_throttle"
                        + " WHERE tenant_id = ? FOR UPDATE",
                (rs, idx) -> {
                    Object maxRaw = rs.getObject("max_active_turns");
                    Object expRaw = rs.getObject("expires_at");
                    Object nowRaw = rs.getObject("db_now");
                    return new ThrottleLockRow(
                            maxRaw == null ? null : ((Number) maxRaw).intValue(),
                            expRaw == null ? null : ((Number) expRaw).longValue(),
                            nowRaw == null ? System.currentTimeMillis() : ((Number) nowRaw).longValue());
                },
                tenantId);
        if (rows.isEmpty()) {
            return null;
        }
        ThrottleLockRow row = rows.getFirst();
        if (row.maxActiveTurns() == null) {
            return null;
        }
        if (row.expiresAt() != null && row.expiresAt() <= row.dbNow()) {
            return null;
        }
        return row.maxActiveTurns();
    }

    private Optional<StoredAudit> findAuditByIdempotency(String actionKind, String targetScope,
            String targetId, String idempotencyKey) {
        return jdbc.query(
                "SELECT audit_id, request_digest, result_json FROM ma_ops_audit_log"
                        + " WHERE action_kind = ? AND target_scope = ? AND target_id = ?"
                        + " AND idempotency_key = ?",
                (rs, idx) -> new StoredAudit(
                        rs.getString("audit_id"),
                        rs.getString("request_digest"),
                        rs.getString("result_json")),
                actionKind, targetScope, targetId, idempotencyKey).stream().findFirst();
    }

    private HarnessDrainResult replayDrain(StoredAudit stored, String requestDigest) {
        if (!stored.requestDigest().equals(requestDigest)) {
            throw new ManagedAgentException(409, "idempotency_conflict",
                    "Idempotency key was already used with a different drain request.");
        }
        HarnessDrainResult parsed = deserialize(stored.resultJson(), HarnessDrainResult.class);
        return new HarnessDrainResult(
                parsed.auditId(),
                parsed.instanceId(),
                parsed.draining(),
                parsed.reason(),
                parsed.operatorPrincipal(),
                parsed.updatedAtMs(),
                true);
    }

    private TenantThrottleResult replayThrottle(StoredAudit stored, String requestDigest) {
        if (!stored.requestDigest().equals(requestDigest)) {
            throw new ManagedAgentException(409, "idempotency_conflict",
                    "Idempotency key was already used with a different throttle request.");
        }
        TenantThrottleResult parsed = deserialize(stored.resultJson(), TenantThrottleResult.class);
        return new TenantThrottleResult(
                parsed.auditId(),
                parsed.tenantId(),
                parsed.throttled(),
                parsed.maxActiveTurns(),
                parsed.expiresAtMs(),
                parsed.reason(),
                parsed.operatorPrincipal(),
                parsed.updatedAtMs(),
                true);
    }

    private String serialize(Object value) {
        try {
            return objectMapper.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Failed to serialize ops audit result", error);
        }
    }

    private <T> T deserialize(String json, Class<T> type) {
        try {
            return objectMapper.readValue(json, type);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Failed to deserialize ops audit result", error);
        }
    }

    private long databaseNow() {
        Long now = jdbc.queryForObject("SELECT " + NOW, Long.class);
        return now == null ? System.currentTimeMillis() : now;
    }

    private record StoredAudit(String auditId, String requestDigest, String resultJson) {
    }

    private record ThrottleLockRow(Integer maxActiveTurns, Long expiresAt, long dbNow) {
    }
}
