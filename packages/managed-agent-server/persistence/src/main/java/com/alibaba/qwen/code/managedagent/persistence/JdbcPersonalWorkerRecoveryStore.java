package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeRequestKeys;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

@Repository
public class JdbcPersonalWorkerRecoveryStore implements PersonalWorkerRecoveryRepository {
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
            long confirmedAtMillis) {
        return transaction.execute(
                status -> {
                    List<Map<String, Object>> blocked =
                            jdbc.queryForList(
                                    "SELECT b.binding_id, b.runtime_generation,"
                                            + " b.provisioner_kind, b.provision_request_id,"
                                            + " b.provision_seed_ciphertext, b.credential_key_id,"
                                            + " b.runtime_instance_id, b.runtime_lease_id,"
                                            + " b.runtime_epoch, b.resource_handle_version,"
                                            + " b.resource_handle_json"
                                            + " FROM ma_runtime_binding b"
                                            + " WHERE b.tenant_id=? AND b.workspace_id=?"
                                            + " AND b.provisioner_kind=?"
                                            + " AND b.binding_state='RECOVERY_BLOCKED'"
                                            + " AND EXISTS (SELECT 1 FROM ma_runtime_session s"
                                            + " WHERE s.binding_id=b.binding_id"
                                            + " AND s.runtime_generation=b.runtime_generation"
                                            + " AND s.tenant_id=? AND s.harness_session_id=?)"
                                            + " FOR UPDATE",
                                    tenantId,
                                    workspaceId,
                                    RuntimeProviderKinds.PERSONAL_WORKER,
                                    tenantId,
                                    sessionId);
                    if (blocked.isEmpty()) {
                        return new ReattachResult(
                                sessionId, workspaceId, nodeId, false, "already_ready", 0);
                    }

                    int released = 0;
                    for (Map<String, Object> row : blocked) {
                        String bindingId = String.valueOf(row.get("binding_id"));
                        long generation = ((Number) row.get("runtime_generation")).longValue();
                        RuntimeRecoveryEvidence evidence =
                                buildEvidence(
                                        row,
                                        bindingId,
                                        tenantId,
                                        actorId,
                                        sessionId,
                                        nodeId,
                                        agentBootId,
                                        hostBootId,
                                        confirmedAtMillis);
                        int updated =
                                jdbc.update(
                                        "UPDATE ma_runtime_binding SET binding_state='LOST',"
                                                + " loss_evidence_json=?, record_version=record_version+1,"
                                                + " last_active_at=?"
                                                + " WHERE binding_id=? AND runtime_generation=?"
                                                + " AND binding_state='RECOVERY_BLOCKED'",
                                        evidence.toJson(),
                                        confirmedAtMillis,
                                        bindingId,
                                        generation);
                        if (updated > 0) {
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

    private RuntimeRecoveryEvidence buildEvidence(
            Map<String, Object> row,
            String bindingId,
            String tenantId,
            String actorId,
            String sessionId,
            String nodeId,
            String agentBootId,
            String hostBootId,
            long confirmedAtMillis) {
        RuntimeProvisionSeed seed = decodeSeed(row, bindingId);
        RuntimeResourceHandle handle = decodeOrSynthesizeHandle(
                row, tenantId, actorId, sessionId, nodeId, agentBootId, hostBootId);
        String provisionRequestId =
                seed != null
                        ? seed.getProvisionRequestId()
                        : nonBlank(str(row.get("provision_request_id")), "pw-prov-" + bindingId);
        String runtimeInstanceId =
                seed != null
                        ? seed.getProvisionalRuntimeId()
                        : nonBlank(str(row.get("runtime_instance_id")), "pw-rt-" + bindingId);
        String runtimeIncarnation =
                seed != null
                        ? seed.getGatewayIncarnation()
                        : nonBlank(agentBootId, "pw-inc-" + bindingId);
        String leaseId =
                seed != null
                        ? seed.getLeaseId()
                        : nonBlank(str(row.get("runtime_lease_id")), "pw-lease-" + bindingId);
        long epoch =
                seed != null
                        ? seed.getEpoch()
                        : (row.get("runtime_epoch") instanceof Number n && n.longValue() > 0
                                ? n.longValue()
                                : 1L);
        return new RuntimeRecoveryEvidence(
                "pw-reattach-" + UUID.randomUUID(),
                RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                "user_confirmed_device_restart:" + sanitizeIdToken(actorId),
                Instant.ofEpochMilli(confirmedAtMillis),
                "personal-worker:" + sanitizeIdToken(nodeId),
                provisionRequestId,
                runtimeInstanceId,
                runtimeIncarnation,
                leaseId,
                epoch,
                handle);
    }

    private RuntimeProvisionSeed decodeSeed(Map<String, Object> row, String bindingId) {
        String ciphertext = str(row.get("provision_seed_ciphertext"));
        String keyId = str(row.get("credential_key_id"));
        SecretProtector protector =
                secretProtectorProvider == null ? null : secretProtectorProvider.getIfAvailable();
        if (ciphertext == null || keyId == null || protector == null) {
            return null;
        }
        try {
            byte[] decoded =
                    protector.unprotect(
                            "runtime-provision-seed:" + RuntimeRequestKeys.valueKey(bindingId),
                            new ProtectedSecret(keyId, ciphertext));
            return RuntimeProvisionSeed.decode(decoded);
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static RuntimeResourceHandle decodeOrSynthesizeHandle(
            Map<String, Object> row,
            String tenantId,
            String actorId,
            String sessionId,
            String nodeId,
            String agentBootId,
            String hostBootId) {
        String kind = str(row.get("provisioner_kind"));
        String handleJson = str(row.get("resource_handle_json"));
        Object versionObj = row.get("resource_handle_version");
        if (kind != null && handleJson != null && versionObj instanceof Number version) {
            return RuntimeResourceHandle.fromJson(kind, version.intValue(), handleJson);
        }
        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("tenantId", tenantId);
        meta.put("actorId", actorId);
        meta.put("sessionId", sessionId);
        meta.put("nodeId", nodeId);
        meta.put("agentBootId", agentBootId == null ? "" : agentBootId);
        meta.put("hostBootId", hostBootId == null ? "" : hostBootId);
        return new RuntimeResourceHandle(RuntimeProviderKinds.PERSONAL_WORKER, 1, meta);
    }

    private static String str(Object value) {
        if (value instanceof byte[] bytes && bytes.length > 0) {
            String decoded = new String(bytes, java.nio.charset.StandardCharsets.UTF_8);
            return decoded.isBlank() ? null : decoded;
        }
        return value instanceof String s && !s.isBlank() ? s : null;
    }

    private static String nonBlank(String candidate, String fallback) {
        return candidate != null && !candidate.isBlank() ? candidate : fallback;
    }

    private static String sanitizeIdToken(String raw) {
        if (raw == null || raw.isBlank()) {
            return "unknown";
        }
        StringBuilder out = new StringBuilder(Math.min(raw.length(), 64));
        for (int i = 0; i < raw.length() && out.length() < 64; i++) {
            char c = raw.charAt(i);
            if ((c >= 'a' && c <= 'z')
                    || (c >= 'A' && c <= 'Z')
                    || (c >= '0' && c <= '9')
                    || c == '-'
                    || c == '_'
                    || c == '.') {
                out.append(c);
            } else {
                out.append('_');
            }
        }
        return out.isEmpty() ? "unknown" : out.toString();
    }
}
