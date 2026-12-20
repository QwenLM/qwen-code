package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRecoveryRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

@Repository
public class JdbcPersonalWorkerRecoveryStore implements PersonalWorkerRecoveryRepository {
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final TransactionTemplate transaction;

    public JdbcPersonalWorkerRecoveryStore(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.json = json;
        this.transaction = new TransactionTemplate(manager);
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
                                    "SELECT binding_id, runtime_generation"
                                            + " FROM ma_runtime_binding"
                                            + " WHERE tenant_id=? AND workspace_id=?"
                                            + " AND provisioner_kind=?"
                                            + " AND binding_state='RECOVERY_BLOCKED' FOR UPDATE",
                                    tenantId,
                                    workspaceId,
                                    RuntimeProviderKinds.PERSONAL_WORKER);
                    if (blocked.isEmpty()) {
                        return new ReattachResult(
                                sessionId, workspaceId, nodeId, false, "already_ready", 0);
                    }
                    Map<String, Object> evidence = new LinkedHashMap<>();
                    evidence.put("reason", "user_confirmed_device_restart");
                    evidence.put("actorId", actorId);
                    evidence.put("sessionId", sessionId);
                    evidence.put("nodeId", nodeId);
                    evidence.put("agentBootId", agentBootId == null ? "" : agentBootId);
                    evidence.put("hostBootId", hostBootId == null ? "" : hostBootId);
                    evidence.put("confirmedAt", confirmedAtMillis);
                    String evidenceJson = encode(evidence);

                    int released = 0;
                    for (Map<String, Object> row : blocked) {
                        String bindingId = String.valueOf(row.get("binding_id"));
                        long generation = ((Number) row.get("runtime_generation")).longValue();
                        int updated =
                                jdbc.update(
                                        "UPDATE ma_runtime_binding SET binding_state='LOST',"
                                                + " loss_evidence_json=?, record_version=record_version+1,"
                                                + " last_active_at=?"
                                                + " WHERE binding_id=? AND runtime_generation=?"
                                                + " AND binding_state='RECOVERY_BLOCKED'",
                                        evidenceJson,
                                        confirmedAtMillis,
                                        bindingId,
                                        generation);
                        if (updated > 0) {
                            released++;
                            jdbc.update(
                                    "UPDATE ma_runtime_session SET session_state='RELEASED',"
                                            + " record_version=record_version+1, last_active_at=?"
                                            + " WHERE binding_id=? AND runtime_generation=?"
                                            + " AND session_state<>'RELEASED'",
                                    confirmedAtMillis,
                                    bindingId,
                                    generation);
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

    private String encode(Map<String, Object> value) {
        try {
            return json.writeValueAsString(value);
        } catch (IOException error) {
            throw new UncheckedIOException(
                    "Failed to serialize personal worker recovery evidence", error);
        }
    }
}
