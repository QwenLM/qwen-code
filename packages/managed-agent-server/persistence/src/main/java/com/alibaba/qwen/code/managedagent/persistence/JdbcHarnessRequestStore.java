package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesCredentials;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ClientFilesRelay;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

@Repository
public class JdbcHarnessRequestStore implements HarnessRequestStore {
    private static final String COLUMNS = "id,request_id,tenant_id,session_id,placement_epoch,holder_boot_id,"
            + "method,path,headers_json,body,deadline,state,reply_status,reply_headers_json,reply_body,"
            + "delivered_at,failure_code,gmt_create,gmt_modified";
    private static final String HELD = "is_harness_pull_held=TRUE AND retired_at IS NULL"
            + " AND harness_placement_state IN ('ACTIVE','QUIESCING')";
    private static final Set<String> REQUEST_HEADERS = Set.of("accept", "accept-encoding", "content-type",
            "x-qwen-client-id", "x-qwen-harness-protocol-version", "x-qwen-harness-boot-id");
    private static final Set<String> REPLY_HEADERS = Set.of("content-type", "content-encoding", "retry-after",
            "x-qwen-harness-boot-id", "x-qwen-event-epoch");
    private static final Set<String> METHODS = Set.of("GET", "POST", "PUT", "PATCH", "DELETE");
    private static final int MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024;
    private static final int MAX_REPLY_BODY_BYTES = 16 * 1024 * 1024 - 1;
    private static final int MAX_HEADER_VALUE_BYTES = 8192;

    private final JdbcTemplate jdbc;
    private final WriterCredentialPolicy credentials;
    private final ClientFilesRelay clientFiles;
    private final ObjectMapper json;
    private final String defaultWorkspaceId;

    public JdbcHarnessRequestStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            WriterCredentialPolicy credentials, ClientFilesRelay clientFiles,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json, ManagedAgentSettings properties) {
        this.jdbc = jdbc;
        this.credentials = credentials;
        this.clientFiles = clientFiles;
        this.json = json;
        this.defaultWorkspaceId = properties.getSessionStore().getWorkspaceId();
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager")
    public Request enqueue(String tenantId, String sessionId, long placementEpoch, String holderInstanceId,
            String holderBootId, String requestId, String method, String path, Map<String, String> headers,
            byte[] body, long timeoutMillis) {
        BrokerValues.requireShortId(requestId, "requestId");
        BrokerValues.requireShortId(holderBootId, "holderBootId");
        BrokerValues.requireInstanceId(holderInstanceId, "holderInstanceId");
        if (placementEpoch < 1 || placementEpoch > ManagedSessionStoreModels.MAX_SAFE_COUNTER
                || method == null || !METHODS.contains(method) || path == null || path.length() > 2048
                || timeoutMillis < 1 || body != null && body.length > MAX_REQUEST_BODY_BYTES) {
            throw new IllegalArgumentException("Invalid Harness request");
        }
        URI uri = URI.create(path);
        if (!path.startsWith("/") || path.startsWith("//") || uri.getRawFragment() != null
                || !uri.normalize().equals(uri)) {
            throw new IllegalArgumentException("Invalid Harness request path");
        }
        Map<String, String> admittedHeaders = headers(headers, REQUEST_HEADERS);
        HeldPlacement current = lockHolder(new SessionKey(tenantId, sessionId), holderInstanceId, holderBootId);
        if (current == null || current.epoch() != placementEpoch) {
            throw JdbcHarnessPlacementStore.blocked("harness_placement_changed");
        }
        RedactedBody redacted = redact(uri.getPath(), method, admittedHeaders, body);
        long now = JdbcHarnessPlacementStore.now(jdbc);
        final long deadline;
        try {
            deadline = Math.addExact(now, timeoutMillis);
        } catch (ArithmeticException overflow) {
            throw new IllegalArgumentException("Harness request timeout is too large", overflow);
        }
        if (deadline > ManagedSessionStoreModels.MAX_SAFE_COUNTER) {
            throw new IllegalArgumentException("Harness request timeout is too large");
        }
        jdbc.update("INSERT INTO ma_harness_request (request_id,tenant_id,session_id,placement_epoch,holder_boot_id,"
                        + "method,path,headers_json,body,client_files_token_hash,deadline,state,gmt_create,gmt_modified)"
                        + " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                requestId, tenantId, sessionId, placementEpoch, holderBootId, method, path,
                writeHeaders(admittedHeaders), redacted.body(), redacted.clientFilesTokenHash(),
                deadline, PENDING, now, now);
        return find(tenantId, requestId);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager")
    public List<Request> deliver(String holderInstanceId, String holderBootId) {
        return deliver(holderInstanceId, holderBootId, MAX_DELIVERY_ITEMS, MAX_DELIVERY_BODY_BYTES);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager")
    public List<Request> deliver(String holderInstanceId, String holderBootId, int limit, long maxBodyBytes) {
        BrokerValues.requireInstanceId(holderInstanceId, "holderInstanceId");
        BrokerValues.requireShortId(holderBootId, "holderBootId");
        if (limit < 1 || limit > MAX_DELIVERY_ITEMS || maxBodyBytes < 1
                || maxBodyBytes > MAX_DELIVERY_BODY_BYTES) {
            throw new IllegalArgumentException("Invalid Harness delivery bound");
        }
        // Read only candidate metadata. A poll may look past races, but need not fetch 32 full bodies.
        List<Candidate> pending = jdbc.query("SELECT r.id,r.tenant_id,r.session_id,r.placement_epoch,"
                        + "COALESCE(OCTET_LENGTH(r.body),0)"
                        + " FROM ma_harness_request r JOIN ma_session m ON m.tenant_id=r.tenant_id"
                        + " AND m.session_id=r.session_id WHERE r.holder_boot_id=? AND r.state='PENDING'"
                        + " AND r.deadline>" + ManagedSchemaTime.SQL_NOW + " AND m.harness_instance_id=?"
                        + " AND m.harness_owner_boot_id=? AND m.harness_placement_epoch=r.placement_epoch"
                        + " AND " + HELD
                        + " ORDER BY r.gmt_create,r.id LIMIT ?",
                (row, index) -> new Candidate(row.getLong(1), new SessionKey(row.getString(2), row.getString(3)),
                        row.getLong(4), row.getInt(5)), holderBootId, holderInstanceId, holderBootId, limit);
        // Takeover and retirement lock the Session before its request rows.
        Map<SessionKey, HeldPlacement> holders = new HashMap<>();
        pending.stream().map(Candidate::session).distinct()
                .sorted(Comparator.comparing(SessionKey::tenantId).thenComparing(SessionKey::sessionId))
                .forEach(session -> holders.put(session, lockHolder(session, holderInstanceId, holderBootId)));

        List<Request> delivered = new ArrayList<>();
        long bytes = 0;
        long deliveredAt = JdbcHarnessPlacementStore.now(jdbc);
        for (Candidate candidate : pending) {
            HeldPlacement holder = holders.get(candidate.session());
            if (holder == null || holder.epoch() != candidate.epoch()) {
                continue;
            }
            if (bytes + candidate.bodyBytes() > maxBodyBytes) {
                break;
            }
            List<StoredRequest> rows = jdbc.query("SELECT " + COLUMNS + ",client_files_token_hash"
                            + " FROM ma_harness_request WHERE id=? AND state='PENDING'"
                            + " AND deadline>" + ManagedSchemaTime.SQL_NOW + " FOR UPDATE",
                    (row, index) -> new StoredRequest(request(row), row.getString("client_files_token_hash")),
                    candidate.id());
            if (rows.isEmpty()) {
                continue;
            }
            StoredRequest stored = rows.getFirst();
            Request request = stored.request();
            RestoredBody restored;
            try {
                restored = restore(stored, holder, holderInstanceId);
            } catch (ManagedAgentException failure) {
                if (!CREDENTIAL_UNAVAILABLE.equals(failure.getCode())) {
                    throw failure;
                }
                refuseDelivery(request.id());
                continue;
            }
            int size = restored.body() == null ? 0 : restored.body().length;
            if (bytes + size > maxBodyBytes) {
                break;
            }
            if (restored.newTokenHash() != null && !clientFiles.replaceTokenHash(request.tenantId(),
                    request.sessionId(), restored.generation(), stored.clientFilesTokenHash(), restored.newTokenHash())) {
                refuseDelivery(request.id());
                continue;
            }
            delivered.add(new Request(request.id(), request.requestId(), request.tenantId(), request.sessionId(),
                    request.placementEpoch(), request.holderBootId(), request.method(), request.path(),
                    request.headers(), restored.body(), request.deadline(), DELIVERED, null, null, null,
                    deliveredAt, null, request.createdAt(), deliveredAt));
            bytes += size;
        }
        if (delivered.isEmpty()) {
            return List.of();
        }
        List<Object> arguments = new ArrayList<>();
        arguments.add(deliveredAt);
        arguments.add(deliveredAt);
        delivered.forEach(item -> arguments.add(item.id()));
        int updated = jdbc.update("UPDATE ma_harness_request SET state='DELIVERED',delivered_at=?,gmt_modified=?,"
                + " client_files_token_hash=NULL WHERE state='PENDING' AND deadline>" + ManagedSchemaTime.SQL_NOW
                + " AND id IN (" + AgentStoreRows.placeholders(delivered.size()) + ")", arguments.toArray());
        if (updated != delivered.size()) {
            throw JdbcHarnessPlacementStore.blocked("harness_request_delivery_conflict");
        }
        return List.copyOf(delivered);
    }

    private HeldPlacement lockHolder(SessionKey session, String instanceId, String bootId) {
        var rows = jdbc.query("SELECT harness_placement_epoch,workspace_id FROM ma_session"
                        + " WHERE tenant_id=? AND session_id=? AND harness_instance_id=? AND harness_owner_boot_id=?"
                        + " AND " + HELD + " FOR UPDATE",
                (row, index) -> new HeldPlacement(row.getLong(1), row.getString(2)),
                session.tenantId(), session.sessionId(), instanceId, bootId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    private void refuseDelivery(long id) {
        jdbc.update("UPDATE ma_harness_request SET state='EXPIRED',failure_code=?,client_files_token_hash=NULL,"
                + " gmt_modified=" + ManagedSchemaTime.SQL_NOW + " WHERE id=? AND state='PENDING'",
                CREDENTIAL_UNAVAILABLE, id);
    }

    @Override
    public Request find(String tenantId, String requestId) {
        List<Request> rows = jdbc.query("SELECT " + COLUMNS + " FROM ma_harness_request"
                        + " WHERE tenant_id=? AND request_id=?", (row, index) -> request(row), tenantId, requestId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    @Override
    public boolean answer(String requestId, String holderBootId, int replyStatus,
            Map<String, String> replyHeaders, byte[] replyBody) {
        BrokerValues.requireShortId(requestId, "requestId");
        BrokerValues.requireShortId(holderBootId, "holderBootId");
        if (replyStatus < 100 || replyStatus > 599
                || replyBody != null && replyBody.length > MAX_REPLY_BODY_BYTES) {
            throw new IllegalArgumentException("Invalid Harness reply");
        }
        return jdbc.update("UPDATE ma_harness_request SET state='ANSWERED',reply_status=?,reply_headers_json=?,"
                        + "reply_body=?,gmt_modified=" + ManagedSchemaTime.SQL_NOW
                        + " WHERE request_id=? AND holder_boot_id=? AND state='DELIVERED'"
                        + " AND deadline>" + ManagedSchemaTime.SQL_NOW,
                replyStatus, writeHeaders(headers(replyHeaders, REPLY_HEADERS)), replyBody,
                requestId, holderBootId) == 1;
    }

    @Override
    public int expireBefore(int limit) {
        requireBatch(limit);
        return jdbc.update("UPDATE ma_harness_request SET state='EXPIRED',client_files_token_hash=NULL,gmt_modified="
                + ManagedSchemaTime.SQL_NOW
                + " WHERE state IN ('PENDING','DELIVERED') AND deadline<=" + ManagedSchemaTime.SQL_NOW
                + " LIMIT ?", limit);
    }

    @Override
    public int deleteRetainedBefore(int limit) {
        requireBatch(limit);
        return jdbc.update("DELETE FROM ma_harness_request WHERE deadline<=(" + ManagedSchemaTime.SQL_NOW
                + ")-? LIMIT ?", RETENTION_MILLIS, limit);
    }

    @Scheduled(fixedDelay = 30_000, scheduler = "managedAgentScheduler")
    public void sweep() {
        for (int batch = 0; batch < 16 && expireBefore(64) == 64; batch++) {
            // Bounded backlog drain.
        }
        for (int batch = 0; batch < 16 && deleteRetainedBefore(256) == 256; batch++) {
            // Bounded backlog drain.
        }
    }

    static int expirePlacement(JdbcTemplate jdbc, String tenantId, String sessionId, long placementEpoch) {
        return jdbc.update("UPDATE ma_harness_request SET state='EXPIRED',client_files_token_hash=NULL,gmt_modified="
                + ManagedSchemaTime.SQL_NOW
                + " WHERE tenant_id=? AND session_id=? AND placement_epoch=? AND state IN ('PENDING','DELIVERED')",
                tenantId, sessionId, placementEpoch);
    }

    private RedactedBody redact(String path, String method, Map<String, String> headers, byte[] body) {
        boolean clientFilesRoute = "POST".equals(method) && path.matches("/session/[^/]+/client-files");
        ObjectNode root = objectBody(headers, body, clientFilesRoute);
        if (root == null) {
            return new RedactedBody(body, null);
        }
        boolean changed = false;
        JsonNode store = root.get("managedSessionStore");
        if (store != null && !store.isObject()) {
            throw new IllegalArgumentException("managedSessionStore must be an object");
        }
        if (store instanceof ObjectNode object) {
            requireCredential(object.get("writerToken"), "writerToken");
            if (!credentials.isBound()) {
                throw credentialUnavailable();
            }
            object.remove("writerToken");
            changed = true;
        }
        String expectedHash = null;
        if (clientFilesRoute && "register".equals(root.path("action").asText())) {
            requireGeneration(root);
            requireCredential(root.get("token"), "token");
            expectedHash = ClientFilesCredentials.hash(root.remove("token").textValue());
            changed = true;
        }
        return new RedactedBody(changed ? writeBody(root) : body, expectedHash);
    }

    private RestoredBody restore(StoredRequest item, HeldPlacement holder, String instanceId) {
        Request request = item.request();
        ObjectNode root = objectBody(request.headers(), request.body(), item.clientFilesTokenHash() != null);
        if (root == null) {
            return new RestoredBody(request.body(), 0, null);
        }
        boolean changed = false;
        JsonNode store = root.get("managedSessionStore");
        if (store instanceof ObjectNode object) {
            if (!credentials.isBound()) {
                throw credentialUnavailable();
            }
            String workspace = holder.workspaceId() == null ? defaultWorkspaceId : holder.workspaceId();
            object.put("writerToken", credentials.issue(request.tenantId(), workspace, request.sessionId(),
                    instanceId, request.holderBootId(), request.placementEpoch()));
            changed = true;
        }
        if (item.clientFilesTokenHash() != null) {
            String token = ClientFilesCredentials.mint();
            root.put("token", token);
            return new RestoredBody(writeBody(root), requireGeneration(root), ClientFilesCredentials.hash(token));
        }
        return new RestoredBody(changed ? writeBody(root) : request.body(), 0, null);
    }

    private ObjectNode objectBody(Map<String, String> headers, byte[] body, boolean requireJson) {
        if (body == null || body.length == 0) {
            if (requireJson) {
                throw new IllegalArgumentException("Missing Harness JSON request body");
            }
            return null;
        }
        String contentType = headers.getOrDefault("content-type", "").toLowerCase(Locale.ROOT);
        if (!requireJson && contentType.startsWith("application/octet-stream")) {
            return null;
        }
        int offset = 0;
        while (offset < body.length && (body[offset] == ' ' || body[offset] == '\t'
                || body[offset] == '\r' || body[offset] == '\n')) {
            offset++;
        }
        boolean bom = body.length >= 3 && body[0] == (byte) 0xef && body[1] == (byte) 0xbb && body[2] == (byte) 0xbf;
        if (!requireJson && !contentType.startsWith("application/json") && !bom
                && (offset == body.length || body[offset] != '{')) {
            return null;
        }
        try {
            JsonNode parsed = json.reader().with(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
                    .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).readTree(body);
            if (!(parsed instanceof ObjectNode object)) {
                throw new IllegalArgumentException("Harness request body must be a JSON object");
            }
            return object;
        } catch (IOException invalid) {
            throw new IllegalArgumentException("Invalid Harness JSON request body");
        }
    }

    private static long requireGeneration(ObjectNode body) {
        JsonNode generation = body.get("generation");
        if (generation == null || !generation.isIntegralNumber() || !generation.canConvertToLong()
                || generation.longValue() < 1 || generation.longValue() > ManagedSessionStoreModels.MAX_SAFE_COUNTER) {
            throw credentialUnavailable();
        }
        return generation.longValue();
    }

    private static void requireCredential(JsonNode value, String name) {
        if (value == null || !value.isTextual() || value.textValue().isBlank()) {
            throw new IllegalArgumentException(name + " must be a non-empty string");
        }
    }

    private static Map<String, String> headers(Map<String, String> source, Set<String> allowed) {
        if (source == null || source.isEmpty()) {
            return Map.of();
        }
        Map<String, String> result = new LinkedHashMap<>();
        for (var entry : source.entrySet()) {
            if (entry.getKey() == null) {
                continue;
            }
            String name = entry.getKey().toLowerCase(Locale.ROOT);
            if (!allowed.contains(name)) {
                continue;
            }
            String value = entry.getValue();
            if (value == null || value.getBytes(StandardCharsets.UTF_8).length > MAX_HEADER_VALUE_BYTES
                    || value.chars().anyMatch(character -> character == '\r' || character == '\n'
                            || character == 0 || character == 0x7f)) {
                throw new IllegalArgumentException("Invalid Harness header");
            }
            if (result.putIfAbsent(name, value) != null) {
                throw new IllegalArgumentException("Duplicate Harness header");
            }
        }
        return Map.copyOf(result);
    }

    private String writeHeaders(Map<String, String> headers) {
        try {
            return json.writeValueAsString(headers);
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException("Invalid Harness headers", error);
        }
    }

    private byte[] writeBody(ObjectNode body) {
        try {
            return json.writeValueAsBytes(body);
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException("Invalid Harness JSON request body", error);
        }
    }

    private Request request(ResultSet row) throws SQLException {
        return new Request(row.getLong("id"), row.getString("request_id"), row.getString("tenant_id"),
                row.getString("session_id"), row.getLong("placement_epoch"), row.getString("holder_boot_id"),
                row.getString("method"), row.getString("path"), readHeaders(row.getString("headers_json")),
                row.getBytes("body"), row.getLong("deadline"), row.getString("state"),
                row.getObject("reply_status", Integer.class), readHeaders(row.getString("reply_headers_json")),
                row.getBytes("reply_body"), row.getObject("delivered_at", Long.class), row.getString("failure_code"),
                row.getLong("gmt_create"), row.getLong("gmt_modified"));
    }

    private Map<String, String> readHeaders(String value) {
        if (value == null) {
            return null;
        }
        try {
            return Map.copyOf(json.readValue(value,
                    json.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, String.class)));
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Stored Harness headers are invalid", error);
        }
    }

    private static void requireBatch(int limit) {
        if (limit < 1 || limit > 256) {
            throw new IllegalArgumentException("Harness request batch must be between 1 and 256");
        }
    }

    private static ManagedAgentException credentialUnavailable() {
        return new ManagedAgentException(409, CREDENTIAL_UNAVAILABLE,
                "The Harness request credential cannot be restored.");
    }

    private record SessionKey(String tenantId, String sessionId) {}

    private record HeldPlacement(long epoch, String workspaceId) {}

    private record Candidate(long id, SessionKey session, long epoch, int bodyBytes) {}

    private record StoredRequest(Request request, String clientFilesTokenHash) {}

    private record RedactedBody(byte[] body, String clientFilesTokenHash) {}

    private record RestoredBody(byte[] body, long generation, String newTokenHash) {}
}
