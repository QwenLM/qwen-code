package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRelayRepository;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

@Repository
@Transactional(transactionManager = "managedAgentTransactionManager")
public class JdbcPersonalWorkerRelayStore implements PersonalWorkerRelayRepository {
    private static final TypeReference<Map<String, String>> STRING_MAP = new TypeReference<>() {};
    private static final String COLUMNS =
            "tenant_id,node_id,request_id,binding_id,runtime_generation,kind,method,path,"
                    + "headers_json,body_ciphertext,credential_key_id,state,"
                    + "claimed_connection_id,response_status,response_headers_json,"
                    + "response_body,error_code,expires_at,gmt_create,gmt_modified";

    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final ObjectProvider<SecretProtector> secretProtectorProvider;
    private final RowMapper<RelayRequest> mapper = this::mapRow;

    public JdbcPersonalWorkerRelayStore(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            ObjectProvider<SecretProtector> secretProtectorProvider) {
        this.jdbc = jdbc;
        this.json = json;
        this.secretProtectorProvider = secretProtectorProvider;
    }

    @Override
    public boolean enqueueBounded(RelayRequest request, int maxQueueDepth) {
        // Lock the owning node row so concurrent enqueues enforce the bounded queue depth atomically.
        jdbc.query(
                "SELECT node_id FROM ma_personal_worker_node"
                        + " WHERE tenant_id=? AND node_id=? FOR UPDATE",
                rs -> {},
                request.tenantId(),
                request.nodeId());
        Integer inFlight =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_personal_worker_request"
                                + " WHERE tenant_id=? AND node_id=? AND state IN (?,?)"
                                + " AND expires_at>?",
                        Integer.class,
                        request.tenantId(),
                        request.nodeId(),
                        PersonalWorkerModels.REQ_QUEUED,
                        PersonalWorkerModels.REQ_CLAIMED,
                        request.createdAt());
        if (inFlight != null && inFlight >= maxQueueDepth) {
            return false;
        }
        String storedBody = request.bodyPayload();
        byte[] keyIdBytes = null;
        SecretProtector protector = secretProtector();
        if (storedBody != null && protector != null) {
            byte[] plainBytes = storedBody.getBytes(StandardCharsets.UTF_8);
            if (plainBytes.length <= 8192) {
                String aad = aadContext(request.tenantId(), request.nodeId(), request.requestId());
                ProtectedSecret sealed = protector.protect(aad, plainBytes);
                storedBody = sealed.getCiphertext();
                keyIdBytes = sealed.getKeyId().getBytes(StandardCharsets.UTF_8);
            }
        }
        jdbc.update(
                "INSERT INTO ma_personal_worker_request ("
                        + COLUMNS
                        + ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                request.tenantId(),
                request.nodeId(),
                request.requestId(),
                request.bindingId(),
                request.runtimeGeneration(),
                request.kind(),
                request.method(),
                request.path(),
                encodeMap(request.headers()),
                storedBody,
                keyIdBytes,
                PersonalWorkerModels.REQ_QUEUED,
                null,
                null,
                null,
                null,
                null,
                request.expiresAt(),
                request.createdAt(),
                request.modifiedAt());
        return true;
    }

    @Override
    public List<RelayRequest> claimNext(
            String tenantId, String nodeId, String connectionId, int maxItems, long now) {
        int limit = Math.max(1, Math.min(maxItems, 32));
        List<RelayRequest> candidates =
                jdbc.query(
                        "SELECT "
                                + COLUMNS
                                + " FROM ma_personal_worker_request"
                                + " WHERE tenant_id=? AND node_id=? AND state=?"
                                + " AND expires_at>? ORDER BY id ASC LIMIT ? FOR UPDATE",
                        mapper,
                        tenantId,
                        nodeId,
                        PersonalWorkerModels.REQ_QUEUED,
                        now,
                        limit);
        if (candidates.isEmpty()) {
            return List.of();
        }
        List<RelayRequest> claimed = new ArrayList<>(candidates.size());
        for (RelayRequest item : candidates) {
            int updated =
                    jdbc.update(
                            "UPDATE ma_personal_worker_request SET state=?,"
                                    + " claimed_connection_id=?, gmt_modified=?"
                                    + " WHERE tenant_id=? AND node_id=? AND request_id=?"
                                    + " AND state=?",
                            PersonalWorkerModels.REQ_CLAIMED,
                            connectionId,
                            now,
                            tenantId,
                            nodeId,
                            item.requestId(),
                            PersonalWorkerModels.REQ_QUEUED);
            if (updated > 0) {
                claimed.add(
                        new RelayRequest(
                                item.tenantId(),
                                item.nodeId(),
                                item.requestId(),
                                item.bindingId(),
                                item.runtimeGeneration(),
                                item.kind(),
                                item.method(),
                                item.path(),
                                item.headers(),
                                item.bodyPayload(),
                                PersonalWorkerModels.REQ_CLAIMED,
                                connectionId,
                                item.responseStatus(),
                                item.responseHeaders(),
                                item.responseBody(),
                                item.errorCode(),
                                item.expiresAt(),
                                item.createdAt(),
                                now));
            }
        }
        return List.copyOf(claimed);
    }

    @Override
    public boolean completeClaimed(
            String tenantId,
            String nodeId,
            String requestId,
            String claimedConnectionId,
            int status,
            Map<String, String> responseHeaders,
            String responseBody,
            String errorCode,
            long now) {
        String terminalState =
                errorCode != null && !errorCode.isBlank()
                        ? PersonalWorkerModels.REQ_FAILED
                        : PersonalWorkerModels.REQ_ANSWERED;
        return jdbc.update(
                        "UPDATE ma_personal_worker_request SET state=?, response_status=?,"
                                + " response_headers_json=?, response_body=?, error_code=?,"
                                + " gmt_modified=?"
                                + " WHERE tenant_id=? AND node_id=? AND request_id=?"
                                + " AND state=? AND claimed_connection_id=?",
                        terminalState,
                        status,
                        encodeMap(responseHeaders),
                        responseBody,
                        errorCode,
                        now,
                        tenantId,
                        nodeId,
                        requestId,
                        PersonalWorkerModels.REQ_CLAIMED,
                        claimedConnectionId)
                > 0;
    }

    @Override
    public RelayRequest find(String tenantId, String nodeId, String requestId) {
        List<RelayRequest> rows =
                jdbc.query(
                        "SELECT "
                                + COLUMNS
                                + " FROM ma_personal_worker_request"
                                + " WHERE tenant_id=? AND node_id=? AND request_id=?",
                        mapper,
                        tenantId,
                        nodeId,
                        requestId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    @Override
    public int expireStale(long now) {
        return jdbc.update(
                "UPDATE ma_personal_worker_request SET state=?, error_code=?,"
                        + " gmt_modified=?"
                        + " WHERE state IN (?,?) AND expires_at<=?",
                PersonalWorkerModels.REQ_EXPIRED,
                "personal_worker_request_expired",
                now,
                PersonalWorkerModels.REQ_QUEUED,
                PersonalWorkerModels.REQ_CLAIMED,
                now);
    }

    @Override
    public int deleteSettledBefore(long cutoffMillis, int limit) {
        List<Long> ids =
                jdbc.queryForList(
                        "SELECT id FROM ma_personal_worker_request"
                                + " WHERE state IN (?,?,?) AND gmt_modified<?"
                                + " ORDER BY id ASC LIMIT ?",
                        Long.class,
                        PersonalWorkerModels.REQ_ANSWERED,
                        PersonalWorkerModels.REQ_FAILED,
                        PersonalWorkerModels.REQ_EXPIRED,
                        cutoffMillis,
                        Math.max(1, limit));
        int deleted = 0;
        for (Long id : ids) {
            deleted += jdbc.update("DELETE FROM ma_personal_worker_request WHERE id=?", id);
        }
        return deleted;
    }

    private RelayRequest mapRow(ResultSet rs, int rowNum) throws SQLException {
        String tenantId = rs.getString("tenant_id");
        String nodeId = rs.getString("node_id");
        String requestId = rs.getString("request_id");
        String storedBody = rs.getString("body_ciphertext");
        byte[] keyIdBytes = rs.getBytes("credential_key_id");
        String bodyPayload = storedBody;
        if (storedBody != null && keyIdBytes != null && keyIdBytes.length > 0) {
            SecretProtector protector = secretProtector();
            if (protector == null) {
                throw new IllegalStateException(
                        "Encrypted personal worker request payload requires SecretProtector");
            }
            String keyId = new String(keyIdBytes, StandardCharsets.UTF_8);
            String aad = aadContext(tenantId, nodeId, requestId);
            byte[] plain = protector.unprotect(aad, new ProtectedSecret(keyId, storedBody));
            bodyPayload = new String(plain, StandardCharsets.UTF_8);
        }
        int statusRaw = rs.getInt("response_status");
        Integer responseStatus = rs.wasNull() ? null : statusRaw;
        return new RelayRequest(
                tenantId,
                nodeId,
                requestId,
                rs.getString("binding_id"),
                rs.getLong("runtime_generation"),
                rs.getString("kind"),
                rs.getString("method"),
                rs.getString("path"),
                decodeMap(rs.getString("headers_json")),
                bodyPayload,
                rs.getString("state"),
                rs.getString("claimed_connection_id"),
                responseStatus,
                decodeMap(rs.getString("response_headers_json")),
                rs.getString("response_body"),
                rs.getString("error_code"),
                rs.getLong("expires_at"),
                rs.getLong("gmt_create"),
                rs.getLong("gmt_modified"));
    }

    private static String aadContext(String tenantId, String nodeId, String requestId) {
        return "personal-worker-request:" + tenantId + ":" + nodeId + ":" + requestId;
    }

    private SecretProtector secretProtector() {
        return secretProtectorProvider == null ? null : secretProtectorProvider.getIfAvailable();
    }

    private String encodeMap(Map<String, String> values) {
        try {
            return json.writeValueAsString(values == null ? Map.of() : values);
        } catch (IOException error) {
            throw new UncheckedIOException("Failed to serialize personal worker header map", error);
        }
    }

    private Map<String, String> decodeMap(String raw) {
        if (raw == null || raw.isBlank()) {
            return Map.of();
        }
        try {
            Map<String, String> parsed = json.readValue(raw, STRING_MAP);
            return parsed == null ? Map.of() : Map.copyOf(new LinkedHashMap<>(parsed));
        } catch (IOException error) {
            throw new UncheckedIOException("Failed to decode personal worker header map", error);
        }
    }
}
