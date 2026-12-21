package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRelayRepository;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

@Repository
@Transactional(transactionManager = "managedAgentTransactionManager")
public class JdbcPersonalWorkerRelayStore implements PersonalWorkerRelayRepository {
    private static final TypeReference<Map<String, String>> STRING_MAP = new TypeReference<>() {};
    private static final TypeReference<List<String>> STRING_LIST = new TypeReference<>() {};
    private static final String CHUNKS_CIPHER_PREFIX = "enc:chunks:v1:";
    private static final String CHUNKS_KEY_MARKER = "chunks:v1";
    private static final String ENVELOPE_MARKER = "__pwEnc";
    private static final int ENVELOPE_VERSION = 2;
    private static final int CHUNK_SIZE_BYTES = 6144;
    private static final int MAX_CONNECTION_ID_LENGTH = 64;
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
        SecretProtector protector = requireSecretProtector();
        String storedBody = null;
        byte[] keyIdBytes = null;
        if (request.bodyPayload() != null) {
            byte[] plainBytes = request.bodyPayload().getBytes(StandardCharsets.UTF_8);
            String aad = aadContext(request.tenantId(), request.nodeId(), request.requestId());
            if (plainBytes.length <= CHUNK_SIZE_BYTES) {
                ProtectedSecret sealed = protector.protect(aad, plainBytes);
                storedBody = sealed.getCiphertext();
                keyIdBytes = sealed.getKeyId().getBytes(StandardCharsets.UTF_8);
            } else {
                storedBody = sealChunked(protector, aad, plainBytes);
                keyIdBytes = CHUNKS_KEY_MARKER.getBytes(StandardCharsets.UTF_8);
            }
        }
        String encodedHeaders =
                sealEnvelope(
                        protector,
                        requestHeadersAad(request.tenantId(), request.nodeId(), request.requestId()),
                        encodeMap(request.headers()));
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
                encodedHeaders,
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
        String normalizedConn = requireConnectionId(connectionId);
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
                            normalizedConn,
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
                                normalizedConn,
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
        String normalizedConn = requireConnectionId(claimedConnectionId);
        int safeStatus = (status >= 0 && status <= 999) ? status : 500;
        SecretProtector protector = requireSecretProtector();
        String sealedHeaders =
                responseHeaders == null || responseHeaders.isEmpty()
                        ? null
                        : sealEnvelope(
                                protector,
                                responseHeadersAad(tenantId, nodeId, requestId),
                                encodeMap(responseHeaders));
        String sealedBody =
                responseBody == null
                        ? null
                        : sealEnvelope(
                                protector,
                                responseBodyAad(tenantId, nodeId, requestId),
                                responseBody);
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
                        safeStatus,
                        sealedHeaders,
                        sealedBody,
                        errorCode,
                        now,
                        tenantId,
                        nodeId,
                        requestId,
                        PersonalWorkerModels.REQ_CLAIMED,
                        normalizedConn)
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
    public void scrubPayloads(String tenantId, String nodeId, String requestId, long now) {
        jdbc.update(
                "UPDATE ma_personal_worker_request SET headers_json='{}', body_ciphertext=NULL,"
                        + " credential_key_id=NULL, response_headers_json=NULL, response_body=NULL,"
                        + " gmt_modified=?"
                        + " WHERE tenant_id=? AND node_id=? AND request_id=?"
                        + " AND state IN (?,?,?)",
                now,
                tenantId,
                nodeId,
                requestId,
                PersonalWorkerModels.REQ_ANSWERED,
                PersonalWorkerModels.REQ_FAILED,
                PersonalWorkerModels.REQ_EXPIRED);
    }

    @Override
    public int expireStale(long now) {
        return jdbc.update(
                "UPDATE ma_personal_worker_request SET state=?, error_code=?,"
                        + " headers_json='{}', body_ciphertext=NULL, credential_key_id=NULL,"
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
            SecretProtector protector = requireSecretProtector();
            String keyId = new String(keyIdBytes, StandardCharsets.UTF_8);
            String aad = aadContext(tenantId, nodeId, requestId);
            byte[] plain =
                    CHUNKS_KEY_MARKER.equals(keyId)
                            ? unsealChunked(protector, aad, storedBody)
                            : protector.unprotect(aad, new ProtectedSecret(keyId, storedBody));
            bodyPayload = new String(plain, StandardCharsets.UTF_8);
        }
        int statusRaw = rs.getInt("response_status");
        Integer responseStatus = rs.wasNull() ? null : statusRaw;
        Map<String, String> requestHeaders =
                decodeEnvelopeMap(
                        requestHeadersAad(tenantId, nodeId, requestId),
                        rs.getString("headers_json"));
        Map<String, String> responseHeaders =
                decodeEnvelopeMap(
                        responseHeadersAad(tenantId, nodeId, requestId),
                        rs.getString("response_headers_json"));
        String responseBody =
                decodeEnvelopeText(
                        responseBodyAad(tenantId, nodeId, requestId),
                        rs.getString("response_body"));
        return new RelayRequest(
                tenantId,
                nodeId,
                requestId,
                rs.getString("binding_id"),
                rs.getLong("runtime_generation"),
                rs.getString("kind"),
                rs.getString("method"),
                rs.getString("path"),
                requestHeaders,
                bodyPayload,
                rs.getString("state"),
                rs.getString("claimed_connection_id"),
                responseStatus,
                responseHeaders,
                responseBody,
                rs.getString("error_code"),
                rs.getLong("expires_at"),
                rs.getLong("gmt_create"),
                rs.getLong("gmt_modified"));
    }

    private static String aadContext(String tenantId, String nodeId, String requestId) {
        return "personal-worker-request:" + tenantId + ":" + nodeId + ":" + requestId;
    }

    private static String requestHeadersAad(String tenantId, String nodeId, String requestId) {
        return "personal-worker-request-headers:" + tenantId + ":" + nodeId + ":" + requestId;
    }

    private static String responseHeadersAad(String tenantId, String nodeId, String requestId) {
        return "personal-worker-response-headers:" + tenantId + ":" + nodeId + ":" + requestId;
    }

    private static String responseBodyAad(String tenantId, String nodeId, String requestId) {
        return "personal-worker-response-body:" + tenantId + ":" + nodeId + ":" + requestId;
    }

    private String sealEnvelope(SecretProtector protector, String aad, String plainText) {
        byte[] plainBytes = plainText.getBytes(StandardCharsets.UTF_8);
        String keyId;
        String ciphertext;
        if (plainBytes.length <= CHUNK_SIZE_BYTES) {
            ProtectedSecret sealed = protector.protect(aad, plainBytes);
            keyId = sealed.getKeyId();
            ciphertext = sealed.getCiphertext();
        } else {
            keyId = CHUNKS_KEY_MARKER;
            ciphertext = sealChunked(protector, aad, plainBytes);
        }
        Map<String, Object> envelope = new LinkedHashMap<>();
        envelope.put(ENVELOPE_MARKER, ENVELOPE_VERSION);
        envelope.put("keyId", keyId);
        envelope.put("ciphertext", ciphertext);
        try {
            return json.writeValueAsString(envelope);
        } catch (IOException error) {
            throw new UncheckedIOException("Failed to serialize encrypted relay envelope", error);
        }
    }

    private Map<String, String> decodeEnvelopeMap(String aad, String raw) {
        if (raw == null || raw.isBlank() || "{}".equals(raw.trim())) {
            return Map.of();
        }
        String plain = decodeEnvelopeText(aad, raw);
        return decodeMap(plain);
    }

    private String decodeEnvelopeText(String aad, String raw) {
        if (raw == null) {
            return null;
        }
        if (raw.startsWith("{")) {
            try {
                JsonNode tree = json.readTree(raw);
                if (tree.isObject() && tree.has(ENVELOPE_MARKER)
                        && tree.path(ENVELOPE_MARKER).asInt() == ENVELOPE_VERSION) {
                    SecretProtector protector = requireSecretProtector();
                    String keyId = tree.path("keyId").asText("");
                    String ciphertext = tree.path("ciphertext").asText("");
                    if (keyId.isBlank() || ciphertext.isBlank()) {
                        throw new IllegalStateException("Malformed encrypted personal worker envelope");
                    }
                    byte[] plain =
                            CHUNKS_KEY_MARKER.equals(keyId)
                                    ? unsealChunked(protector, aad, ciphertext)
                                    : protector.unprotect(aad, new ProtectedSecret(keyId, ciphertext));
                    return new String(plain, StandardCharsets.UTF_8);
                }
            } catch (IOException ignored) {
                // Non-JSON literal text falls through below.
            }
        }
        return raw;
    }

    private String sealChunked(SecretProtector protector, String baseAad, byte[] plain) {
        int totalChunks = Math.max(1, (plain.length + CHUNK_SIZE_BYTES - 1) / CHUNK_SIZE_BYTES);
        List<String> sealedChunks = new ArrayList<>(totalChunks);
        for (int index = 0; index < totalChunks; index++) {
            int start = index * CHUNK_SIZE_BYTES;
            int end = Math.min(plain.length, start + CHUNK_SIZE_BYTES);
            byte[] slice = Arrays.copyOfRange(plain, start, end);
            String chunkAad = baseAad + ":chunk:" + index + "/" + totalChunks;
            ProtectedSecret sealed = protector.protect(chunkAad, slice);
            sealedChunks.add(sealed.getKeyId() + ":" + sealed.getCiphertext());
        }
        try {
            return CHUNKS_CIPHER_PREFIX + json.writeValueAsString(sealedChunks);
        } catch (IOException error) {
            throw new UncheckedIOException("Failed to serialize encrypted payload chunks", error);
        }
    }

    private byte[] unsealChunked(SecretProtector protector, String baseAad, String raw) {
        if (!raw.startsWith(CHUNKS_CIPHER_PREFIX)) {
            throw new IllegalStateException("Malformed chunked encrypted personal worker payload");
        }
        List<String> sealedChunks;
        try {
            sealedChunks = json.readValue(raw.substring(CHUNKS_CIPHER_PREFIX.length()), STRING_LIST);
        } catch (IOException error) {
            throw new UncheckedIOException("Failed to decode encrypted payload chunks", error);
        }
        if (sealedChunks == null || sealedChunks.isEmpty()) {
            throw new IllegalStateException("Empty chunked encrypted personal worker payload");
        }
        int totalChunks = sealedChunks.size();
        ByteArrayOutputStream out =
                new ByteArrayOutputStream(Math.min(totalChunks, 16) * CHUNK_SIZE_BYTES);
        for (int index = 0; index < totalChunks; index++) {
            String token = sealedChunks.get(index);
            int sep = token == null ? -1 : token.indexOf(':');
            if (sep <= 0) {
                throw new IllegalStateException("Malformed encrypted personal worker chunk");
            }
            String keyId = token.substring(0, sep);
            String ciphertext = token.substring(sep + 1);
            String chunkAad = baseAad + ":chunk:" + index + "/" + totalChunks;
            byte[] slice = protector.unprotect(chunkAad, new ProtectedSecret(keyId, ciphertext));
            out.write(slice, 0, slice.length);
        }
        return out.toByteArray();
    }

    private SecretProtector requireSecretProtector() {
        SecretProtector protector =
                secretProtectorProvider == null ? null : secretProtectorProvider.getIfAvailable();
        if (protector == null) {
            throw new ManagedAgentException(
                    503,
                    "personal_worker_encryption_unavailable",
                    "Personal NAT Worker relay requires a configured SecretProtector.");
        }
        return protector;
    }

    private static String requireConnectionId(String connectionId) {
        if (connectionId == null || connectionId.isBlank()
                || connectionId.length() > MAX_CONNECTION_ID_LENGTH) {
            throw new ManagedAgentException(
                    400,
                    "invalid_connection_id",
                    "Worker connectionId must be 1..64 characters.");
        }
        return connectionId.trim();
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
