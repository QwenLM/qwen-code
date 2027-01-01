package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ExternalReattachResult;
import com.alibaba.qwen.code.managedagent.repository.ExternalOwnerRecoveryRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalOwnerLossDeclarer.BindingTarget;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Supplier;

/**
 * Durable H2/MySQL-compatible audit and idempotency store for owner-confirmed
 * external binding recovery using the existing {@code ma_operation} table
 * (zero DDL).
 */
@Repository
public class JdbcExternalOwnerRecoveryRepository implements ExternalOwnerRecoveryRepository {
    private static final String SCOPE_KIND = "SESSION";
    private static final String OPERATION_KIND = "WORKSPACE_RECOVERY";
    private static final String TARGET_KIND = "EXTERNAL_OWNER_REATTACH";
    private static final String STATE_IN_PROGRESS = "IN_PROGRESS";
    private static final String STATE_COMPLETED = "COMPLETED";
    private static final String EVIDENCE_SOURCE = "owner-confirmed-reattach";
    private static final long CLAIM_LEASE_MS = 30_000L;

    private final JdbcTemplate jdbc;
    private final ExternalStorageRegistrationStore externalRegistrations;
    private final TransactionTemplate transaction;
    private final ObjectMapper json = new ObjectMapper();

    public JdbcExternalOwnerRecoveryRepository(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            ExternalStorageRegistrationStore externalRegistrations,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager txManager) {
        this.jdbc = jdbc;
        this.externalRegistrations = externalRegistrations;
        this.transaction = new TransactionTemplate(txManager);
    }

    /**
     * Releases {@code ma_runtime_session} execution-storage holders for a
     * private {@code external-workspace} binding explicitly marked {@code LOST}
     * by its owner. Keeps {@link JdbcWorkspaceExecutionStore#releaseLost}
     * closed for ordinary enterprise external workspaces.
     */
    public void releaseExternalHolders(RuntimeBindingRecord saved) {
        if (saved == null || saved.getRequest() == null
                || !RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(saved.getRequest().getProvisionerKind())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        boolean ownerConfirmed = (saved.getLossEvidence() != null
                && EVIDENCE_SOURCE.equals(saved.getLossEvidence().source()))
                || (saved.getStopEvidence() != null
                        && EVIDENCE_SOURCE.equals(saved.getStopEvidence().source()));
        if (saved.getState() != RuntimeBindingRecord.State.LOST
                || !saved.hasStoppedWriters()
                || saved.getLossEvidence() == null
                || !ownerConfirmed
                || saved.getOperationOwner() == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        String tenantId = saved.getRequest().getScope().getTenantId();
        String storageId = saved.getRequest().getStorageId();
        var reg = externalRegistrations.find(tenantId, storageId).orElse(null);
        if (reg == null || reg.ephemeral() || reg.privateOwnerActorId() == null || !reg.ownerSelfRecovery()) {
            throw WorkspaceExecutionStore.unavailable();
        }
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenantId);
            List<Boolean> exact = jdbc.query(
                    "SELECT binding_id, runtime_generation, binding_state, tenant_id,"
                            + " workspace_id, storage_id, record_version, operation_owner,"
                            + " operation_generation, operation_lease_until,"
                            + " loss_evidence_json, stop_evidence_json,"
                            + " UNIX_TIMESTAMP() AS db_seconds,"
                            + " EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6)) AS db_micros"
                            + " FROM ma_runtime_binding WHERE binding_id = ? FOR UPDATE",
                    (row, idx) -> saved.getBindingId().equals(row.getString("binding_id"))
                            && saved.getGeneration() == row.getLong("runtime_generation")
                            && "LOST".equals(row.getString("binding_state"))
                            && tenantId.equals(row.getString("tenant_id"))
                            && saved.getRequest().getScope().getWorkspaceId().equals(row.getString("workspace_id"))
                            && storageId.equals(row.getString("storage_id"))
                            && saved.getVersion() == row.getLong("record_version")
                            && saved.getOperationOwner().equals(row.getString("operation_owner"))
                            && saved.getOperationGeneration() == row.getLong("operation_generation")
                            && ManagedSchemaTime.timestamp(row, "operation_lease_until") != null
                            && ManagedSchemaTime.timestamp(row, "operation_lease_until").toInstant()
                                    .isAfter(Instant.ofEpochMilli(
                                            row.getLong("db_seconds") * 1000
                                                    + row.getLong("db_micros") / 1000))
                            && row.getString("loss_evidence_json") != null
                            && row.getString("stop_evidence_json") != null,
                    saved.getBindingId());
            if (exact.size() != 1 || !exact.getFirst()
                    || jdbc.queryForObject(
                            "SELECT COUNT(*) FROM ma_tool_execution WHERE binding_id = ?"
                                    + " AND runtime_generation = ?"
                                    + " AND execution_state NOT IN ('SETTLED', 'ABANDONED')"
                                    + " AND NOT (execution_state = 'PREPARED'"
                                    + " AND execution_call_id LIKE 'terminal-attach:%:process')",
                            Long.class, saved.getBindingId(), saved.getGeneration()) != 0) {
                throw WorkspaceExecutionStore.unavailable();
            }
            List<Map<String, Object>> storageRows = jdbc.query(
                    "SELECT physical_id, storage_kind, registration_json FROM ma_storage"
                            + " WHERE tenant_id = ? AND storage_id = ? FOR UPDATE",
                    (rs, idx) -> {
                        Map<String, Object> m = new LinkedHashMap<>();
                        m.put("physical_id", rs.getBytes("physical_id"));
                        m.put("storage_kind", rs.getString("storage_kind"));
                        m.put("registration_json", rs.getString("registration_json"));
                        return m;
                    },
                    tenantId, storageId);
            if (storageRows.size() != 1
                    || !"EXTERNAL".equals(storageRows.getFirst().get("storage_kind"))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            byte[] physicalId = (byte[]) storageRows.getFirst().get("physical_id");
            String registrationJson = (String) storageRows.getFirst().get("registration_json");
            if (physicalId == null || registrationJson == null) {
                throw WorkspaceExecutionStore.unavailable();
            }
            var decoded = ExternalStorageRegistry.decodeRegistration(registrationJson);
            if (decoded.ephemeral() || decoded.privateOwnerActorId() == null || !decoded.ownerSelfRecovery()) {
                throw WorkspaceExecutionStore.unavailable();
            }
            List<Map<String, Object>> owners = jdbc.query(
                    "SELECT holder_id, binding_id, runtime_generation, runtime_session_id,"
                            + " maintenance_id, maintenance_generation"
                            + " FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE",
                    (rs, idx) -> ManagedSchemaRows.read(rs),
                    (Object) physicalId);
            if (owners.size() != 1) {
                throw WorkspaceExecutionStore.unavailable();
            }
            Map<String, Object> owner = owners.getFirst();
            boolean emptyOwner = owner.get("holder_id") == null
                    && owner.get("binding_id") == null
                    && owner.get("runtime_generation") == null
                    && owner.get("runtime_session_id") == null;
            boolean exactOwner = owner.get("holder_id") != null
                    && saved.getBindingId().equals(owner.get("binding_id"))
                    && owner.get("runtime_generation") instanceof Number gen
                    && saved.getGeneration() == gen.longValue();
            boolean otherBindingOwner = owner.get("holder_id") != null
                    && owner.get("binding_id") != null
                    && !saved.getBindingId().equals(owner.get("binding_id"));
            if (owner.get("maintenance_id") != null
                    || owner.get("maintenance_generation") != null) {
                throw WorkspaceExecutionStore.unavailable();
            }
            List<byte[]> memberKeys = jdbc.query(
                    "SELECT execution_storage_id FROM ma_runtime_session"
                            + " WHERE binding_id = ? AND runtime_generation = ?"
                            + " AND execution_storage_id IS NOT NULL FOR UPDATE",
                    (rs, idx) -> rs.getBytes("execution_storage_id"),
                    saved.getBindingId(), saved.getGeneration());
            if (!emptyOwner && !exactOwner && (!otherBindingOwner || !memberKeys.isEmpty())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (memberKeys.stream().anyMatch(member -> !Arrays.equals(physicalId, member))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_runtime_binding WHERE binding_id = ?"
                            + " AND runtime_generation = ? AND operation_owner = ?"
                            + " AND operation_generation = ? AND operation_lease_until > "
                            + ManagedSchemaTime.SQL_NOW,
                    Long.class, saved.getBindingId(), saved.getGeneration(),
                    saved.getOperationOwner(), saved.getOperationGeneration()) != 1) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (!memberKeys.isEmpty()) {
                jdbc.update(
                        "UPDATE ma_runtime_session SET execution_storage_id = NULL, is_rewind_pending = FALSE"
                                + " WHERE binding_id = ? AND runtime_generation = ?"
                                + " AND execution_storage_id = ?",
                        saved.getBindingId(), saved.getGeneration(), physicalId);
            }
            if (exactOwner) {
                int released = jdbc.update(
                        "UPDATE ma_storage_owner SET holder_id = NULL, binding_id = NULL,"
                                + " runtime_generation = NULL, runtime_session_id = NULL"
                                + " WHERE physical_id = ? AND binding_id = ? AND runtime_generation = ?",
                        physicalId, saved.getBindingId(), saved.getGeneration());
                if (released != 1) {
                    throw WorkspaceExecutionStore.unavailable();
                }
            }
        });
    }

    @Override
    public boolean isOwnerSelfRecoveryEligible(String tenantId, String actorId, String storageId) {
        if (tenantId == null || actorId == null || storageId == null || externalRegistrations == null) {
            return false;
        }
        // The registration read translates infrastructure and decode failures
        // into retryable 503s; propagating them keeps a transient outage from
        // being reported as a permanent ineligibility.
        return externalRegistrations.find(tenantId, storageId)
                .map(reg -> !reg.ephemeral()
                        && reg.ownerSelfRecovery()
                        && actorId.equals(reg.privateOwnerActorId()))
                .orElse(false);
    }

    @Override
    public Claim claimOrLoad(String tenantId, String sessionId, String workspaceId,
            String storageId, String actorId, String idempotencyKey, String requestDigest,
            String reason, Supplier<List<BindingTarget>> candidateTargets) {
        String claimOwner = "eor-claim-" + UUID.randomUUID();
        byte[] scopeId = ManagedSchemaKeys.identity(sessionId);
        byte[] targetId = ManagedSchemaKeys.identity(storageId);
        String actorDigest = actorDigest(tenantId, actorId);
        String idempotencyDigest = ManagedSchemaKeys.key(idempotencyKey);
        Claim existing = loadOrAcquireExisting(scopeId, targetId, actorDigest,
                idempotencyDigest, requestDigest, claimOwner);
        if (existing != null) {
            return existing;
        }
        String operationId = "eor-" + UUID.randomUUID();
        List<BindingTarget> supplied = candidateTargets == null ? null : candidateTargets.get();
        List<BindingTarget> frozenTargets = supplied == null ? List.of() : List.copyOf(supplied);
        byte[] operationRef = operationRef(tenantId, sessionId, storageId, operationId);
        String requestJson = encodeRequest(sessionId, workspaceId, storageId, reason,
                frozenTargets, List.of());
        long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
        try {
            jdbc.update(
                    "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id,"
                            + " operation_kind, tenant_id, session_id, workspace_id, target_kind,"
                            + " target_id, storage_id, idempotency_key, idempotency_digest,"
                            + " request_digest, actor_digest, request_json, result_json,"
                            + " state, phase, claim_owner, claim_generation, claim_until,"
                            + " gmt_create, gmt_modified, completed_at)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL,"
                            + " ?, ?, ?, 1, ?, ?, ?, NULL)",
                    operationRef, SCOPE_KIND, scopeId, operationId,
                    OPERATION_KIND, tenantId, sessionId, workspaceId, TARGET_KIND,
                    targetId, storageId, idempotencyKey, idempotencyDigest,
                    requestDigest, actorDigest, requestJson,
                    STATE_IN_PROGRESS, STATE_IN_PROGRESS, claimOwner, now + CLAIM_LEASE_MS,
                    now, now);
            return new Claim(operationId, claimOwner, 1L, frozenTargets, null);
        } catch (DuplicateKeyException duplicate) {
            Claim acquired = loadOrAcquireExisting(scopeId, targetId, actorDigest,
                    idempotencyDigest, requestDigest, claimOwner);
            if (acquired == null) {
                throw busy();
            }
            return acquired;
        }
    }

    private Claim loadOrAcquireExisting(byte[] scopeId, byte[] targetId, String actorDigest,
            String idempotencyDigest, String requestDigest, String claimOwner) {
        return transaction.execute(status -> {
            List<Map<String, Object>> rows = jdbc.query(
                    "SELECT operation_ref, operation_id, request_digest, request_json,"
                            + " result_json, state, claim_generation, claim_until,"
                            + " " + ManagedSchemaTime.SQL_NOW + " AS db_now"
                            + " FROM ma_operation"
                            + " WHERE scope_kind = ? AND scope_id = ? AND operation_kind = ?"
                            + " AND target_id = ? AND actor_digest = ? AND idempotency_digest = ?"
                            + " FOR UPDATE",
                    (rs, idx) -> {
                        Map<String, Object> m = ManagedSchemaRows.read(rs);
                        m.put("operation_ref", rs.getBytes("operation_ref"));
                        return m;
                    },
                    SCOPE_KIND, scopeId, OPERATION_KIND, targetId, actorDigest, idempotencyDigest);
            if (rows.isEmpty()) {
                return null;
            }
            Map<String, Object> row = rows.getFirst();
            if (!requestDigest.equals(row.get("request_digest"))) {
                throw new ManagedAgentException(409, "idempotency_conflict",
                        "Idempotency-Key was already used with a different recovery request.");
            }
            String state = (String) row.get("state");
            if (STATE_COMPLETED.equals(state)) {
                ExternalReattachResult stored = decodeResult((String) row.get("result_json"));
                ExternalReattachResult replayed = new ExternalReattachResult(
                        stored.operationId(), stored.sessionId(), stored.workspaceId(),
                        stored.clearedBindingIds(), stored.state(), true);
                return new Claim(replayed.operationId(), null, 0L, List.of(), replayed);
            }
            long dbNow = ((Number) row.get("db_now")).longValue();
            Long claimUntil = row.get("claim_until") instanceof Number n ? n.longValue() : null;
            if (claimUntil != null && claimUntil > dbNow) {
                throw busy();
            }
            long currentGen = row.get("claim_generation") instanceof Number n ? n.longValue() : 0L;
            long nextGen = currentGen + 1L;
            byte[] existingRef = (byte[]) row.get("operation_ref");
            int updated = jdbc.update(
                    "UPDATE ma_operation SET claim_owner = ?, claim_generation = ?,"
                            + " claim_until = ?, gmt_modified = ?"
                            + " WHERE operation_ref = ? AND state = ? AND claim_generation = ?",
                    claimOwner, nextGen, dbNow + CLAIM_LEASE_MS, dbNow,
                    existingRef, STATE_IN_PROGRESS, currentGen);
            if (updated != 1) {
                throw busy();
            }
            String existingOperationId = (String) row.get("operation_id");
            List<BindingTarget> frozenTargets = decodeTargets((String) row.get("request_json"));
            return new Claim(existingOperationId, claimOwner, nextGen, frozenTargets, null);
        });
    }

    @Override
    public ExternalReattachResult complete(String tenantId, String sessionId, String workspaceId,
            String storageId, String actorId, String operationId, String idempotencyKey,
            String requestDigest, String claimOwner, long claimGeneration,
            String reason, List<BindingTarget> targets, List<String> clearedBindingIds,
            List<String> evidenceIds, String state) {
        ExternalReattachResult result = new ExternalReattachResult(
                operationId, sessionId, workspaceId, List.copyOf(clearedBindingIds), state, false);
        byte[] operationRef = operationRef(tenantId, sessionId, storageId, operationId);
        String requestJson = encodeRequest(sessionId, workspaceId, storageId, reason,
                targets == null ? List.of() : targets,
                evidenceIds == null ? List.of() : evidenceIds);
        String resultJson = encode(result);
        return transaction.execute(status -> {
            long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
            int updated = jdbc.update(
                    "UPDATE ma_operation SET request_json = ?, result_json = ?,"
                            + " state = ?, phase = ?, claim_owner = NULL, claim_until = NULL,"
                            + " gmt_modified = ?, completed_at = ?"
                            + " WHERE operation_ref = ? AND state = ?"
                            + " AND claim_owner = ? AND claim_generation = ?",
                    requestJson, resultJson, STATE_COMPLETED, STATE_COMPLETED, now, now,
                    operationRef, STATE_IN_PROGRESS, claimOwner, claimGeneration);
            if (updated == 1) {
                return result;
            }
            List<Map<String, Object>> rows = jdbc.query(
                    "SELECT state, request_digest, result_json FROM ma_operation"
                            + " WHERE operation_ref = ?",
                    (rs, idx) -> ManagedSchemaRows.read(rs),
                    (Object) operationRef);
            if (!rows.isEmpty() && STATE_COMPLETED.equals(rows.getFirst().get("state"))) {
                if (!requestDigest.equals(rows.getFirst().get("request_digest"))) {
                    throw new ManagedAgentException(409, "idempotency_conflict",
                            "Idempotency-Key was already used with a different recovery request.");
                }
                ExternalReattachResult stored = decodeResult((String) rows.getFirst().get("result_json"));
                return new ExternalReattachResult(
                        stored.operationId(), stored.sessionId(), stored.workspaceId(),
                        stored.clearedBindingIds(), stored.state(), true);
            }
            throw busy();
        });
    }

    @Override
    public void releaseClaim(String tenantId, String sessionId, String storageId,
            String operationId, String claimOwner, long claimGeneration) {
        byte[] operationRef = operationRef(tenantId, sessionId, storageId, operationId);
        long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
        jdbc.update(
                "UPDATE ma_operation SET claim_owner = NULL, claim_until = 0, gmt_modified = ?"
                        + " WHERE operation_ref = ? AND state = ?"
                        + " AND claim_owner = ? AND claim_generation = ?",
                now, operationRef, STATE_IN_PROGRESS, claimOwner, claimGeneration);
    }

    private static byte[] operationRef(String tenantId, String sessionId,
            String storageId, String operationId) {
        return ManagedIdentityRefs.operationRef(
                OPERATION_KIND, tenantId, SCOPE_KIND, sessionId, storageId, operationId)
                .getBytes(StandardCharsets.UTF_8);
    }

    private static String actorDigest(String tenantId, String actorId) {
        byte[] key = ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        return ManagedSchemaKeys.key(new String(key, StandardCharsets.UTF_8));
    }

    private static RuntimeBrokerException busy() {
        return new RuntimeBrokerException(503, "runtime_broker_busy",
                "External owner recovery is already in progress for this Idempotency-Key; retry shortly.",
                true);
    }

    private String encodeRequest(String sessionId, String workspaceId, String storageId,
            String reason, List<BindingTarget> targets, List<String> evidenceIds) {
        Map<String, Object> requestBody = new LinkedHashMap<>();
        requestBody.put("sessionId", sessionId);
        requestBody.put("workspaceId", workspaceId);
        requestBody.put("storageId", storageId);
        if (reason != null && !reason.isBlank()) {
            requestBody.put("reason", reason);
        }
        List<Map<String, Object>> serializedTargets = new ArrayList<>(targets.size());
        for (BindingTarget target : targets) {
            Map<String, Object> entry = new LinkedHashMap<>();
            entry.put("bindingId", target.bindingId());
            entry.put("generation", target.generation());
            serializedTargets.add(entry);
        }
        requestBody.put("targets", serializedTargets);
        if (!evidenceIds.isEmpty()) {
            requestBody.put("evidenceIds", evidenceIds);
        }
        return encode(requestBody);
    }

    private List<BindingTarget> decodeTargets(String raw) {
        try {
            JsonNode root = json.readTree(raw);
            JsonNode targetsNode = root.path("targets");
            if (!targetsNode.isArray()) {
                return List.of();
            }
            List<BindingTarget> targets = new ArrayList<>();
            for (JsonNode entry : targetsNode) {
                String bindingId = entry.path("bindingId").asText(null);
                if (bindingId != null && !bindingId.isBlank() && entry.has("generation")) {
                    targets.add(new BindingTarget(bindingId, entry.path("generation").asLong()));
                }
            }
            return List.copyOf(targets);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Failed to deserialize external owner recovery targets", error);
        }
    }

    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Failed to serialize external owner recovery audit record", error);
        }
    }

    private ExternalReattachResult decodeResult(String raw) {
        try {
            return json.readValue(raw, ExternalReattachResult.class);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Failed to deserialize external owner recovery audit record", error);
        }
    }
}
