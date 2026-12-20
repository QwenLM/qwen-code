package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeRequestKeys;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

@Repository
public class JdbcPersonalWorkerRecoveryStore implements PersonalWorkerRecoveryRepository {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String UI_BLOCKED_CONDITION =
            "(b.binding_state='RECOVERY_BLOCKED'"
                    + " OR (b.binding_state='LOST' AND (b.loss_evidence_json IS NULL OR EXISTS"
                    + " (SELECT 1 FROM ma_runtime_slot sl"
                    + " WHERE sl.active_binding_id=b.binding_id))))";
    private static final String CONFIRMABLE_CONDITION =
            "(b.binding_state='RECOVERY_BLOCKED'"
                    + " OR (b.binding_state='LOST' AND b.loss_evidence_json IS NULL))";
    private static final String CONFIRMABLE_UNALIASED_CONDITION =
            "(binding_state='RECOVERY_BLOCKED'"
                    + " OR (binding_state='LOST' AND loss_evidence_json IS NULL))";
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final ObjectProvider<SecretProtector> secretProtectorProvider;

    public JdbcPersonalWorkerRecoveryStore(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            ObjectProvider<SecretProtector> secretProtectorProvider) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.secretProtectorProvider = secretProtectorProvider;
    }

    @Override
    public ReattachResult confirmPersonalWorkerReattach(
            String tenantId,
            String actorId,
            String sessionId,
            String workspaceId,
            String nodeId,
            String agentBootId,
            String hostBootId,
            List<ReattachTarget> verifiedBindings,
            long confirmedAtMillis) {
        return transaction.execute(
                status -> {
                    requireUnchangedNodeBootIdentity(
                            tenantId, nodeId, agentBootId, hostBootId);
                    if (verifiedBindings == null || verifiedBindings.isEmpty()) {
                        return new ReattachResult(
                                sessionId, workspaceId, nodeId, false, "already_ready", 0);
                    }

                    int released = 0;
                    for (ReattachTarget target : verifiedBindings) {
                        Map<String, Object> row =
                                requireMatchingBlockedBinding(
                                        tenantId, workspaceId, target);
                        String bindingId = target.bindingId();
                        long generation = target.generation();
                        RuntimeProvisionSeed seed = requireDecodedSeed(row, bindingId);
                        if (target.runtimeInstanceId() == null
                                || !target.runtimeInstanceId()
                                        .equals(seed.getProvisionalRuntimeId())) {
                            throw new ManagedAgentException(
                                    409,
                                    "personal_worker_recovery_conflict",
                                    "Probed runtime identity does not match the binding being recovered; retry confirmation.");
                        }
                        RuntimeResourceHandle handle = requireDecodedHandle(row);
                        Instant confirmedAt = Instant.ofEpochMilli(confirmedAtMillis);
                        String hostDomain = boundedId("personal-worker:" + tenantId + ":" + nodeId);
                        String source = boundedId("user_confirmed_device_restart:" + actorId);
                        RuntimeRecoveryEvidence lossEvidence =
                                new RuntimeRecoveryEvidence(
                                        "pw-reattach-loss-" + UUID.randomUUID(),
                                        RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                                        source,
                                        confirmedAt,
                                        hostDomain,
                                        seed.getProvisionRequestId(),
                                        seed.getProvisionalRuntimeId(),
                                        seed.getGatewayIncarnation(),
                                        seed.getLeaseId(),
                                        seed.getEpoch(),
                                        handle);
                        RuntimeRecoveryEvidence stopEvidence =
                                new RuntimeRecoveryEvidence(
                                        "pw-reattach-stop-" + UUID.randomUUID(),
                                        RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED,
                                        source,
                                        confirmedAt,
                                        hostDomain,
                                        seed.getProvisionRequestId(),
                                        seed.getProvisionalRuntimeId(),
                                        seed.getGatewayIncarnation(),
                                        seed.getLeaseId(),
                                        seed.getEpoch(),
                                        handle);
                        int updated =
                                jdbc.update(
                                        "UPDATE ma_runtime_binding SET binding_state='LOST',"
                                                + " loss_evidence_json=?, stop_evidence_json=?,"
                                                + " record_version=record_version+1,"
                                                + " last_active_at=?"
                                                + " WHERE binding_id=? AND runtime_generation=?"
                                                + " AND tenant_id=? AND workspace_id=?"
                                                + " AND " + CONFIRMABLE_UNALIASED_CONDITION,
                                        lossEvidence.toJson(),
                                        stopEvidence.toJson(),
                                        confirmedAtMillis,
                                        bindingId,
                                        generation,
                                        tenantId,
                                        workspaceId);
                        if (updated != 1) {
                            throw new ManagedAgentException(
                                    409,
                                    "personal_worker_recovery_conflict",
                                    "Personal worker binding changed during recovery confirmation; retry.");
                        }
                        released++;
                        jdbc.update(
                                "UPDATE ma_runtime_session SET session_state='RELEASED',"
                                        + " record_version=record_version+1, last_active_at=?"
                                        + " WHERE binding_id=? AND runtime_generation=?"
                                        + " AND tenant_id=? AND harness_session_id=?"
                                        + " AND session_state<>'RELEASED'",
                                confirmedAtMillis,
                                bindingId,
                                generation,
                                tenantId,
                                sessionId);
                    }
                    return new ReattachResult(
                            sessionId,
                            workspaceId,
                            nodeId,
                            released > 0,
                            released > 0 ? "recovered" : "already_ready",
                            released);
                });
    }

    private void requireUnchangedNodeBootIdentity(
            String tenantId, String nodeId, String expectedAgentBootId, String expectedHostBootId) {
        List<Map<String, Object>> nodes =
                jdbc.queryForList(
                        "SELECT state, agent_boot_id, host_boot_id FROM ma_personal_worker_node"
                                + " WHERE tenant_id=? AND node_id=? FOR UPDATE",
                        tenantId,
                        nodeId);
        if (nodes.isEmpty() || !"ACTIVE".equals(str(nodes.getFirst().get("state")))) {
            throw new ManagedAgentException(
                    409,
                    "personal_worker_revoked",
                    "Personal worker device is not active.");
        }
        String actualAgentBootId = str(nodes.getFirst().get("agent_boot_id"));
        String actualHostBootId = str(nodes.getFirst().get("host_boot_id"));
        if (!Objects.equals(actualAgentBootId, normalizeBlank(expectedAgentBootId))
                || !Objects.equals(actualHostBootId, normalizeBlank(expectedHostBootId))) {
            throw new ManagedAgentException(
                    409,
                    "personal_worker_recovery_boot_changed",
                    "Personal worker boot identity changed during recovery confirmation; retry.");
        }
    }

    private Map<String, Object> requireMatchingBlockedBinding(
            String tenantId, String workspaceId, ReattachTarget target) {
        List<Map<String, Object>> rows =
                jdbc.queryForList(
                        "SELECT b.binding_id, b.runtime_generation,"
                                + " b.provisioner_kind, b.provision_request_id,"
                                + " b.provision_seed_ciphertext, b.credential_key_id,"
                                + " b.runtime_instance_id, b.runtime_lease_id,"
                                + " b.runtime_epoch, b.resource_handle_version,"
                                + " b.resource_handle_json"
                                + " FROM ma_runtime_binding b"
                                + " WHERE b.binding_id=? AND b.runtime_generation=?"
                                + " AND b.tenant_id=? AND b.workspace_id=?"
                                + " AND b.provisioner_kind=?"
                                + " AND " + CONFIRMABLE_CONDITION
                                + " FOR UPDATE",
                        target.bindingId(),
                        target.generation(),
                        tenantId,
                        workspaceId,
                        RuntimeProviderKinds.PERSONAL_WORKER);
        if (rows.size() != 1) {
            throw new ManagedAgentException(
                    409,
                    "personal_worker_recovery_conflict",
                    "Probed binding is no longer awaiting recovery confirmation; retry.");
        }
        return rows.getFirst();
    }

    @Override
    public BlockedPersonalWorker findBlockedPersonalWorker(
            String tenantId, String workspaceId, String sessionId) {
        List<BlockedPersonalWorker> workers =
                findBlockedWorkers(tenantId, workspaceId, sessionId, UI_BLOCKED_CONDITION, 1);
        return workers.isEmpty() ? null : workers.getFirst();
    }

    @Override
    public List<BlockedPersonalWorker> findBlockedPersonalWorkers(
            String tenantId, String workspaceId, String sessionId) {
        return findBlockedWorkers(tenantId, workspaceId, sessionId, CONFIRMABLE_CONDITION, 50);
    }

    private List<BlockedPersonalWorker> findBlockedWorkers(
            String tenantId,
            String workspaceId,
            String sessionId,
            String stateCondition,
            int limit) {
        List<Map<String, Object>> rows =
                jdbc.queryForList(
                        "SELECT b.binding_id, b.runtime_generation, b.runtime_instance_id,"
                                + " b.provision_seed_ciphertext, b.credential_key_id,"
                                + " b.storage_id"
                                + " FROM ma_runtime_binding b"
                                + " WHERE b.tenant_id=? AND b.workspace_id=?"
                                + " AND b.provisioner_kind=?"
                                + " AND " + stateCondition
                                + " AND EXISTS (SELECT 1 FROM ma_runtime_session s"
                                + " WHERE s.binding_id=b.binding_id"
                                + " AND s.runtime_generation=b.runtime_generation"
                                + " AND s.tenant_id=? AND s.harness_session_id=?)"
                                + " ORDER BY b.runtime_generation DESC LIMIT ?",
                        tenantId,
                        workspaceId,
                        RuntimeProviderKinds.PERSONAL_WORKER,
                        tenantId,
                        sessionId,
                        limit);
        List<BlockedPersonalWorker> result = new ArrayList<>();
        for (Map<String, Object> row : rows) {
            String bindingId = String.valueOf(row.get("binding_id"));
            long generation = ((Number) row.get("runtime_generation")).longValue();
            String storageId = str(row.get("storage_id"));
            String nodeId = null;
            String deviceName = null;
            String ownerActorId = null;
            if (storageId != null) {
                List<Map<String, Object>> owners =
                        jdbc.queryForList(
                                "SELECT n.node_id, n.display_name, n.actor_id"
                                        + " FROM ma_storage_owner o"
                                        + " JOIN ma_personal_worker_node n"
                                        + " ON n.tenant_id=o.tenant_id AND n.node_id=o.mount_host_id"
                                        + " WHERE o.tenant_id=? AND o.storage_id=?"
                                        + " AND o.storage_kind='PERSONAL' LIMIT 1",
                                tenantId,
                                storageId);
                if (!owners.isEmpty()) {
                    nodeId = str(owners.getFirst().get("node_id"));
                    deviceName = str(owners.getFirst().get("display_name"));
                    ownerActorId = str(owners.getFirst().get("actor_id"));
                }
            }
            String runtimeInstanceId = str(row.get("runtime_instance_id"));
            String runtimeIncarnation = null;
            SecretProtector protector = secretProtectorProvider.getIfAvailable();
            String ciphertext = str(row.get("provision_seed_ciphertext"));
            String keyId = str(row.get("credential_key_id"));
            if (protector != null && ciphertext != null && keyId != null) {
                try {
                    byte[] decoded =
                            protector.unprotect(
                                    "runtime-provision-seed:"
                                            + RuntimeRequestKeys.valueKey(bindingId),
                                    new ProtectedSecret(keyId, ciphertext));
                    RuntimeProvisionSeed seed = RuntimeProvisionSeed.decode(decoded);
                    runtimeInstanceId = seed.getProvisionalRuntimeId();
                    runtimeIncarnation = seed.getGatewayIncarnation();
                } catch (RuntimeException ignored) {
                    // Read-only projection; confirmation decrypts fail-closed.
                }
            }
            String interruptedToolSummary =
                    buildInterruptedToolSummary(bindingId, generation, sessionId, deviceName);
            result.add(
                    new BlockedPersonalWorker(
                            bindingId,
                            generation,
                            nodeId,
                            deviceName,
                            ownerActorId,
                            runtimeInstanceId,
                            runtimeIncarnation,
                            interruptedToolSummary));
        }
        return result;
    }

    @Override
    public List<TransitionedBinding> findLostBindingsForSession(
            String tenantId, String workspaceId, String sessionId) {
        return jdbc.query(
                "SELECT b.binding_id, b.runtime_generation"
                        + " FROM ma_runtime_binding b"
                        + " WHERE b.tenant_id=? AND b.workspace_id=?"
                        + " AND b.provisioner_kind=?"
                        + " AND b.binding_state='LOST'"
                        + " AND EXISTS (SELECT 1 FROM ma_runtime_session s"
                        + " WHERE s.binding_id=b.binding_id"
                        + " AND s.runtime_generation=b.runtime_generation"
                        + " AND s.tenant_id=? AND s.harness_session_id=?)",
                (rs, idx) ->
                        new TransitionedBinding(
                                rs.getString("binding_id"), rs.getLong("runtime_generation")),
                tenantId,
                workspaceId,
                RuntimeProviderKinds.PERSONAL_WORKER,
                tenantId,
                sessionId);
    }

    private String buildInterruptedToolSummary(
            String bindingId, long generation, String sessionId, String deviceName) {
        List<Map<String, Object>> execs =
                jdbc.queryForList(
                        "SELECT tool_call_id, execution_state, reference_json"
                                + " FROM ma_tool_execution"
                                + " WHERE binding_id=? AND runtime_generation=?"
                                + " AND harness_session_id=?"
                                + " AND execution_state NOT IN ('SETTLED', 'ABANDONED')"
                                + " ORDER BY id DESC LIMIT 1",
                        bindingId,
                        generation,
                        sessionId);
        String devicePrefix = deviceName != null ? deviceName : "Personal worker";
        if (execs.isEmpty()) {
            return devicePrefix + " restarted during an in-flight tool execution.";
        }
        Map<String, Object> exec = execs.getFirst();
        String callId = str(exec.get("tool_call_id"));
        String toolLabel = extractToolName(str(exec.get("reference_json")));
        if (toolLabel != null) {
            return devicePrefix + " restarted during tool execution (" + toolLabel + ").";
        }
        if (callId != null) {
            return devicePrefix + " restarted during tool execution (" + callId + ").";
        }
        return devicePrefix + " restarted during an in-flight tool execution.";
    }

    private static String extractToolName(String referenceJson) {
        if (referenceJson == null) {
            return null;
        }
        try {
            JsonNode node = JSON.readTree(referenceJson);
            String toolName = node.path("toolName").asText(null);
            return toolName != null && !toolName.isBlank() ? toolName : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    private RuntimeProvisionSeed requireDecodedSeed(Map<String, Object> row, String bindingId) {
        String ciphertext = str(row.get("provision_seed_ciphertext"));
        String keyId = str(row.get("credential_key_id"));
        SecretProtector protector = secretProtectorProvider.getIfAvailable();
        if (ciphertext == null || keyId == null || protector == null) {
            throw new ManagedAgentException(
                    503,
                    "personal_worker_recovery_unavailable",
                    "Original runtime identity credential is unavailable; retry recovery confirmation.");
        }
        try {
            byte[] decoded =
                    protector.unprotect(
                            "runtime-provision-seed:" + RuntimeRequestKeys.valueKey(bindingId),
                            new ProtectedSecret(keyId, ciphertext));
            return RuntimeProvisionSeed.decode(decoded);
        } catch (RuntimeException error) {
            throw new ManagedAgentException(
                    503,
                    "personal_worker_recovery_unavailable",
                    "Unable to decrypt original runtime identity; retry recovery confirmation.",
                    error);
        }
    }

    private static RuntimeResourceHandle requireDecodedHandle(Map<String, Object> row) {
        String kind = str(row.get("provisioner_kind"));
        String handleJson = str(row.get("resource_handle_json"));
        Object versionObj = row.get("resource_handle_version");
        if (kind == null || handleJson == null || !(versionObj instanceof Number version)) {
            throw new ManagedAgentException(
                    503,
                    "personal_worker_recovery_unavailable",
                    "Original runtime resource handle is missing; cannot confirm recovery.");
        }
        try {
            return RuntimeResourceHandle.fromJson(kind, version.intValue(), handleJson);
        } catch (RuntimeException error) {
            throw new ManagedAgentException(
                    503,
                    "personal_worker_recovery_unavailable",
                    "Original runtime resource handle is unreadable; cannot confirm recovery.",
                    error);
        }
    }

    private static String normalizeBlank(String value) {
        return value == null || value.isBlank() ? null : value;
    }

    private static String boundedId(String raw) {
        String cleaned = raw == null ? "unknown" : raw.replace('\0', '_');
        return cleaned.length() > 128 ? cleaned.substring(0, 128) : cleaned;
    }

    private static String str(Object value) {
        if (value instanceof byte[] bytes && bytes.length > 0) {
            String decoded = new String(bytes, StandardCharsets.UTF_8);
            return decoded.isBlank() ? null : decoded;
        }
        return value instanceof String s && !s.isBlank() ? s : null;
    }
}
