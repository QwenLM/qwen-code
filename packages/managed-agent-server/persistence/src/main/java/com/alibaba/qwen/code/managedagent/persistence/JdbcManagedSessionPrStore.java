package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionPr;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionPrStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;

/**
 * Zero-migration JDBC store for session PR bindings backed by {@code ma_session_record}
 * ({@code record_kind = 'DOMAIN'}, {@code domain = 'session_pr'}, {@code record_id = 'bindings'})
 * and content-addressed inline {@code ma_resource} entries.
 */
public class JdbcManagedSessionPrStore implements ManagedSessionPrStore {
    public static final String DOMAIN = "session_pr";
    public static final String RECORD_ID = "bindings";
    public static final String RESOURCE_KIND = "managed-session-pr-bindings";
    private static final List<String> COMMENT_ACTIVITY_FIELDS = List.of(
            "commentsObservedAt",
            "latestComment",
            "verification",
            "reviewDecision",
            "approvedBy",
            "approvedByTotal",
            "changesRequestedBy",
            "changesRequestedByTotal",
            "unresolvedReviewThreads",
            "unresolvedReviewThreadsTruncated",
            "unresolvedReviewThreadAuthors",
            "unresolvedReviewThreadAuthorsTotal");
    // Approval attribution belongs to a commit; never carry it onto a new head.
    private static final List<String> HEAD_SCOPED_REVIEW_ACTIVITY_FIELDS = List.of(
            "reviewDecision",
            "approvedBy",
            "approvedByTotal");

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final ObjectMapper json;

    public JdbcManagedSessionPrStore(
            JdbcTemplate jdbc,
            PlatformTransactionManager transactionManager,
            ObjectMapper json) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(transactionManager);
        this.json = json;
    }

    @Override
    public List<WebShellSessionPr> findSessionPrs(String tenantId, String sessionId) {
        if (tenantId == null || sessionId == null) {
            return List.of();
        }
        return findSessionPrs(tenantId, List.of(sessionId)).getOrDefault(sessionId, List.of());
    }

    @Override
    public Map<String, List<WebShellSessionPr>> findSessionPrs(String tenantId, List<String> sessionIds) {
        if (tenantId == null || sessionIds == null || sessionIds.isEmpty()) {
            return Map.of();
        }
        List<String> distinct = sessionIds.stream()
                .filter(id -> id != null && !id.isBlank())
                .distinct()
                .toList();
        if (distinct.isEmpty()) {
            return Map.of();
        }
        String placeholders = String.join(", ", Collections.nCopies(distinct.size(), "?"));
        List<Object> args = new ArrayList<>(distinct.size() + 3);
        args.add(tenantId);
        args.add(DOMAIN);
        args.add(RECORD_ID);
        args.addAll(distinct);
        Map<String, List<WebShellSessionPr>> result = new LinkedHashMap<>();
        jdbc.query(
                "SELECT r.session_id, res.kind, res.state, res.storage_kind,"
                        + " res.byte_length, res.sha256, res.inline_bytes"
                        + " FROM ma_session_record r"
                        + " LEFT JOIN ma_resource res ON res.tenant_id = r.tenant_id"
                        + " AND res.session_id = r.session_id"
                        + " AND res.resource_id = r.record_resource_id"
                        + " WHERE r.tenant_id = ? AND r.domain = ? AND r.record_id = ?"
                        + " AND r.record_kind = 'DOMAIN'"
                        + " AND r.session_id IN (" + placeholders + ")",
                row -> {
                    String sessionId = row.getString(1);
                    String kind = row.getString(2);
                    String state = row.getString(3);
                    String storageKind = row.getString(4);
                    long byteLength = row.getLong(5);
                    String sha256 = row.getString(6);
                    byte[] bytes = row.getBytes(7);
                    if (!RESOURCE_KIND.equals(kind)
                            || !"REFERENCED".equals(state)
                            || !"MYSQL_INLINE".equals(storageKind)
                            || bytes == null
                            || byteLength != bytes.length
                            || sha256 == null
                            || !sha256.equals(DigestUtils.sha256Hex(bytes))) {
                        throw new IllegalStateException(
                                "Stored session PR bindings failed integrity verification for session " + sessionId);
                    }
                    List<WebShellSessionPr> prs = decodePayload(sessionId, bytes);
                    if (!prs.isEmpty()) {
                        result.put(sessionId, prs);
                    }
                },
                args.toArray());
        return result;
    }

    @Override
    public List<WebShellSessionPr> upsertPrs(String tenantId, String sessionId, String workspaceId,
            List<WebShellSessionPr> additions) {
        if (additions == null || additions.isEmpty()) {
            return findSessionPrs(tenantId, sessionId);
        }
        return transaction.execute(status -> {
            lockSession(tenantId, sessionId);
            return upsertLocked(tenantId, sessionId, workspaceId, additions);
        });
    }

    @Override
    public List<WebShellSessionPr> upsertPrsAuthorized(String tenantId, String sessionId, String workspaceId,
            List<WebShellSessionPr> additions, Runnable authorizeInTransaction) {
        return transaction.execute(status -> {
            authorizeInTransaction.run();
            if (additions == null || additions.isEmpty()) {
                return findSessionPrs(tenantId, sessionId);
            }
            return upsertLocked(tenantId, sessionId, workspaceId, additions);
        });
    }

    private List<WebShellSessionPr> upsertLocked(String tenantId, String sessionId, String workspaceId,
            List<WebShellSessionPr> additions) {
        List<WebShellSessionPr> current = new ArrayList<>(findSessionPrs(tenantId, sessionId));
        for (WebShellSessionPr incoming : additions) {
            if (incoming == null || incoming.number() <= 0
                    || incoming.url() == null || incoming.url().isBlank()) {
                continue;
            }
            int matchIndex = findIndex(current, incoming.number(), incoming.url());
            String createdAt = incoming.createdAt() != null && !incoming.createdAt().isBlank()
                    ? incoming.createdAt()
                    : Instant.now().toString();
            if (matchIndex >= 0) {
                WebShellSessionPr existing = current.get(matchIndex);
                current.set(matchIndex, merge(existing, incoming));
            } else {
                if (current.size() >= MAX_SESSION_PRS) {
                    current.removeFirst();
                }
                current.add(new WebShellSessionPr(
                        incoming.number(),
                        incoming.url(),
                        createdAt,
                        incoming.state(),
                        incoming.headRefName(),
                        incoming.baseRefName(),
                        incoming.isDraft(),
                        incoming.mergeStateStatus(),
                        incoming.source(),
                        incoming.role(),
                        incoming.activity()));
            }
        }
        writeRecord(tenantId, sessionId, resolveWorkspaceId(tenantId, sessionId, workspaceId), current);
        return List.copyOf(current);
    }

    @Override
    public List<WebShellSessionPr> unbindPr(String tenantId, String sessionId, String workspaceId,
            int number, String url) {
        return transaction.execute(status -> {
            lockSession(tenantId, sessionId);
            List<WebShellSessionPr> current = new ArrayList<>(findSessionPrs(tenantId, sessionId));
            if (url == null || url.isBlank()) {
                long matchCount = current.stream().filter(pr -> pr.number() == number).count();
                if (matchCount > 1) {
                    throw new ManagedAgentException(409, "ambiguous_pr_number",
                            "Multiple pull requests share number #" + number
                                    + "; specify url to unbind a specific binding.");
                }
            }
            boolean removed = current.removeIf(pr -> matches(pr, number, url));
            if (removed) {
                writeRecord(tenantId, sessionId, resolveWorkspaceId(tenantId, sessionId, workspaceId), current);
            }
            return List.copyOf(current);
        });
    }

    @Override
    public List<WebShellSessionPr> applyRefreshUpdates(String tenantId, String sessionId, String workspaceId,
            Map<String, WebShellSessionPr> updatesByRequestedUrl) {
        if (updatesByRequestedUrl == null || updatesByRequestedUrl.isEmpty()) {
            return findSessionPrs(tenantId, sessionId);
        }
        Map<String, WebShellSessionPr> normalizedUpdates = new LinkedHashMap<>();
        for (Map.Entry<String, WebShellSessionPr> entry : updatesByRequestedUrl.entrySet()) {
            String key = canonicalUrlKey(entry.getKey());
            if (key != null && entry.getValue() != null) {
                normalizedUpdates.put(key, entry.getValue());
            }
        }
        if (normalizedUpdates.isEmpty()) {
            return findSessionPrs(tenantId, sessionId);
        }
        return transaction.execute(status -> {
            lockSession(tenantId, sessionId);
            List<WebShellSessionPr> current = new ArrayList<>(findSessionPrs(tenantId, sessionId));
            boolean changed = false;
            for (int i = 0; i < current.size(); i++) {
                WebShellSessionPr existing = current.get(i);
                String key = canonicalUrlKey(existing.url());
                if (key == null) {
                    continue;
                }
                WebShellSessionPr update = normalizedUpdates.get(key);
                if (update == null || (update.number() > 0 && update.number() != existing.number())) {
                    continue;
                }
                WebShellSessionPr merged = mergeRefresh(existing, update);
                if (!merged.equals(existing)) {
                    current.set(i, merged);
                    changed = true;
                }
            }
            if (changed) {
                writeRecord(tenantId, sessionId, resolveWorkspaceId(tenantId, sessionId, workspaceId), current);
            }
            return List.copyOf(current);
        });
    }

    private void lockSession(String tenantId, String sessionId) {
        jdbc.queryForList(
                "SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                String.class, tenantId, sessionId);
    }

    private String resolveWorkspaceId(String tenantId, String sessionId, String workspaceId) {
        if (workspaceId != null && !workspaceId.isBlank()) {
            return workspaceId;
        }
        List<String> rows = jdbc.queryForList(
                "SELECT workspace_id FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenantId, sessionId);
        return rows.isEmpty() || rows.getFirst() == null ? "" : rows.getFirst();
    }

    private void writeRecord(String tenantId, String sessionId, String workspaceId,
            List<WebShellSessionPr> prs) {
        byte[] bytes = encodePayload(prs);
        if (bytes.length > ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES) {
            Long previousLength = storedPayloadLength(tenantId, sessionId);
            if (previousLength == null || bytes.length > previousLength) {
                throw new ManagedAgentException(413, "payload_too_large",
                        "Session PR bindings payload exceeds maximum inline resource size.");
            }
        }
        String digest = DigestUtils.sha256Hex(bytes);
        String resourceId = RESOURCE_KIND + ":" + digest;
        try {
            jdbc.update(
                    "INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id,"
                            + " kind, schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                            + " VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', "
                            + ManagedSchemaTime.SQL_NOW + ")",
                    tenantId, workspaceId, sessionId, resourceId, RESOURCE_KIND,
                    bytes.length, digest, bytes);
        } catch (DuplicateKeyException ignored) {
            // Identical content digest already exists for this Session.
        }
        String ownerRef = JdbcManagedExtensionRecordStore.sessionRecordOwnerRef(sessionId, DOMAIN, RECORD_ID);
        List<Map<String, Object>> existing = jdbc.queryForList(
                "SELECT record_resource_id, revision FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?",
                tenantId, sessionId, DOMAIN, RECORD_ID);
        long nextRevision;
        if (existing.isEmpty()) {
            nextRevision = 1L;
            jdbc.update(
                    "INSERT INTO ma_session_record (record_kind, tenant_id, workspace_id,"
                            + " session_id, domain, record_id, revision, record_resource_id, gmt_create)"
                            + " VALUES ('DOMAIN', ?, ?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                    tenantId, workspaceId, sessionId, DOMAIN, RECORD_ID, nextRevision, resourceId);
        } else {
            String previousResource = (String) existing.getFirst().get("record_resource_id");
            long currentRevision = ((Number) existing.getFirst().get("revision")).longValue();
            if (Objects.equals(previousResource, resourceId)) {
                return;
            }
            nextRevision = currentRevision + 1;
            jdbc.update(
                    "UPDATE ma_session_record SET revision = ?, record_resource_id = ?"
                            + " WHERE tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?",
                    nextRevision, resourceId, tenantId, sessionId, DOMAIN, RECORD_ID);
        }
        jdbc.update(
                "DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                        + " AND owner_kind = 'SESSION_RECORD' AND owner_ref = ?",
                tenantId, sessionId, ManagedSchemaKeys.identity(ownerRef));
        JdbcManagedExtensionRecordStore.referenceProjectionResource(
                jdbc, ownerRef, nextRevision, tenantId, workspaceId, sessionId, resourceId);
        for (Map<String, Object> row : existing) {
            String previous = (String) row.get("record_resource_id");
            if (previous != null && !previous.equals(resourceId)) {
                jdbc.update(
                        "DELETE FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND kind = ?"
                                + " AND NOT EXISTS (SELECT 1 FROM ma_resource_ref f WHERE f.tenant_id = ? AND f.session_id = ?"
                                + " AND f.resource_id = ?)",
                        tenantId, sessionId, previous, RESOURCE_KIND, tenantId, sessionId, previous);
            }
        }
    }

    private Long storedPayloadLength(String tenantId, String sessionId) {
        List<Long> rows = jdbc.query(
                "SELECT res.byte_length FROM ma_session_record r"
                        + " LEFT JOIN ma_resource res ON res.tenant_id = r.tenant_id"
                        + " AND res.session_id = r.session_id"
                        + " AND res.resource_id = r.record_resource_id"
                        + " WHERE r.tenant_id = ? AND r.session_id = ? AND r.domain = ? AND r.record_id = ?",
                (rs, index) -> {
                    long value = rs.getLong(1);
                    return rs.wasNull() ? null : value;
                },
                tenantId, sessionId, DOMAIN, RECORD_ID);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    private byte[] encodePayload(List<WebShellSessionPr> prs) {
        ObjectNode root = json.createObjectNode();
        root.put("version", 1);
        ArrayNode array = root.putArray("prs");
        for (WebShellSessionPr pr : prs) {
            array.add(json.valueToTree(pr));
        }
        return root.toString().getBytes(StandardCharsets.UTF_8);
    }

    private List<WebShellSessionPr> decodePayload(String sessionId, byte[] bytes) {
        if (bytes == null || bytes.length == 0) {
            throw new IllegalStateException(
                    "Stored session PR bindings payload is empty for session " + sessionId);
        }
        try {
            JsonNode root = json.readTree(bytes);
            if (root == null || !root.isObject() || !root.path("prs").isArray()) {
                throw new IllegalStateException(
                        "Malformed stored session PR bindings for session " + sessionId);
            }
            JsonNode array = root.path("prs");
            List<WebShellSessionPr> prs = new ArrayList<>(array.size());
            for (JsonNode item : array) {
                WebShellSessionPr parsed = json.treeToValue(item, WebShellSessionPr.class);
                if (parsed != null && parsed.number() > 0
                        && parsed.url() != null && !parsed.url().isBlank()) {
                    prs.add(parsed);
                }
            }
            return List.copyOf(prs);
        } catch (IOException error) {
            throw new IllegalStateException(
                    "Malformed stored session PR bindings for session " + sessionId, error);
        }
    }

    private static int findIndex(List<WebShellSessionPr> list, int number, String url) {
        for (int i = 0; i < list.size(); i++) {
            if (matches(list.get(i), number, url)) {
                return i;
            }
        }
        return -1;
    }

    private static boolean matches(WebShellSessionPr pr, int number, String url) {
        if (pr.number() != number) {
            return false;
        }
        if (url == null || url.isBlank()) {
            return true;
        }
        String targetKey = canonicalUrlKey(url);
        String prKey = canonicalUrlKey(pr.url());
        return targetKey != null && targetKey.equals(prKey);
    }

    private static String canonicalUrlKey(String rawUrl) {
        if (rawUrl == null || rawUrl.isBlank()) {
            return null;
        }
        String trimmed = rawUrl.trim();
        int cut = trimmed.length();
        int query = trimmed.indexOf('?');
        if (query >= 0 && query < cut) {
            cut = query;
        }
        int hash = trimmed.indexOf('#');
        if (hash >= 0 && hash < cut) {
            cut = hash;
        }
        String base = trimmed.substring(0, cut);
        while (base.endsWith("/")) {
            base = base.substring(0, base.length() - 1);
        }
        return base.isEmpty() ? null : base.toLowerCase(Locale.ROOT);
    }

    private static WebShellSessionPr mergeRefresh(WebShellSessionPr existing, WebShellSessionPr update) {
        boolean staleView = isOlderField(existing.activity(), update.activity(), "observedAt");
        WebShellSessionPr viewSource = staleView ? existing : update;
        return new WebShellSessionPr(
                existing.number(),
                update.url() != null && !update.url().isBlank() ? update.url() : existing.url(),
                existing.createdAt(),
                viewSource.state() != null ? viewSource.state() : existing.state(),
                viewSource.headRefName() != null ? viewSource.headRefName() : existing.headRefName(),
                viewSource.baseRefName() != null ? viewSource.baseRefName() : existing.baseRefName(),
                viewSource.isDraft() != null ? viewSource.isDraft() : existing.isDraft(),
                viewSource.mergeStateStatus() != null ? viewSource.mergeStateStatus() : existing.mergeStateStatus(),
                existing.source(),
                existing.role(),
                mergeRefreshActivity(existing.activity(), update.activity()));
    }

    private static JsonNode mergeRefreshActivity(JsonNode existing, JsonNode incoming) {
        if (incoming == null || incoming.isNull()) {
            return existing;
        }
        if (existing == null || existing.isNull() || !existing.isObject() || !incoming.isObject()) {
            return incoming;
        }
        JsonNode incomingCommentsAt = incoming.get("commentsObservedAt");
        boolean incomingHasComments = isNonBlankText(incomingCommentsAt);
        boolean staleView = isOlderField(existing, incoming, "observedAt");
        boolean staleComments = incomingHasComments
                && isOlderField(existing, incoming, "commentsObservedAt");
        boolean headMoved = headChanged(existing, incoming);
        if (incomingHasComments && !staleComments && !staleView) {
            return incoming;
        }
        ObjectNode merged;
        if (staleView) {
            merged = ((ObjectNode) existing).deepCopy();
            if (incomingHasComments && !staleComments) {
                for (String field : COMMENT_ACTIVITY_FIELDS) {
                    if (incoming.has(field) && !incoming.get(field).isNull()) {
                        merged.set(field, incoming.get(field).deepCopy());
                    } else {
                        merged.remove(field);
                    }
                }
            }
        } else {
            merged = ((ObjectNode) incoming).deepCopy();
            if (incomingHasComments) {
                for (String field : COMMENT_ACTIVITY_FIELDS) {
                    if (headMoved && HEAD_SCOPED_REVIEW_ACTIVITY_FIELDS.contains(field)) {
                        continue;
                    }
                    if (existing.has(field) && !existing.get(field).isNull()) {
                        merged.set(field, existing.get(field).deepCopy());
                    } else {
                        merged.remove(field);
                    }
                }
            } else {
                for (String field : COMMENT_ACTIVITY_FIELDS) {
                    if (headMoved && HEAD_SCOPED_REVIEW_ACTIVITY_FIELDS.contains(field)) {
                        continue;
                    }
                    if ((!merged.has(field) || merged.get(field).isNull())
                            && existing.has(field) && !existing.get(field).isNull()) {
                        merged.set(field, existing.get(field).deepCopy());
                    }
                }
            }
        }
        if (headMoved) {
            merged.remove("approvedBy");
            merged.remove("approvedByTotal");
            if (staleView) {
                JsonNode decision = merged.get("reviewDecision");
                if (decision == null || decision.isNull()
                        || "approved".equals(decision.asText())) {
                    merged.put("reviewDecision", "review_required");
                }
            }
        }
        return merged;
    }

    private static boolean isOlderField(JsonNode existing, JsonNode incoming, String field) {
        if (existing == null || existing.isNull() || incoming == null || incoming.isNull()) {
            return false;
        }
        JsonNode existingValue = existing.get(field);
        JsonNode incomingValue = incoming.get(field);
        return isNonBlankText(existingValue)
                && isNonBlankText(incomingValue)
                && isOlderObservation(incomingValue.asText(), existingValue.asText());
    }

    private static boolean isNonBlankText(JsonNode node) {
        return node != null && node.isTextual() && !node.asText().isBlank();
    }

    private static boolean isOlderObservation(String incoming, String existing) {
        int comparison;
        try {
            comparison = Instant.parse(incoming).compareTo(Instant.parse(existing));
        } catch (DateTimeParseException ignored) {
            comparison = incoming.compareTo(existing);
        }
        return comparison < 0;
    }

    private static boolean headChanged(JsonNode existing, JsonNode incoming) {
        JsonNode previousHead = existing.get("headSha");
        JsonNode nextHead = incoming.get("headSha");
        return isNonBlankText(previousHead)
                && isNonBlankText(nextHead)
                && !previousHead.asText().equals(nextHead.asText());
    }

    private static WebShellSessionPr merge(WebShellSessionPr existing, WebShellSessionPr incoming) {
        return new WebShellSessionPr(
                incoming.number() > 0 ? incoming.number() : existing.number(),
                incoming.url() != null && !incoming.url().isBlank() ? incoming.url() : existing.url(),
                existing.createdAt() != null ? existing.createdAt() : incoming.createdAt(),
                incoming.state() != null ? incoming.state() : existing.state(),
                incoming.headRefName() != null ? incoming.headRefName() : existing.headRefName(),
                incoming.baseRefName() != null ? incoming.baseRefName() : existing.baseRefName(),
                incoming.isDraft() != null ? incoming.isDraft() : existing.isDraft(),
                incoming.mergeStateStatus() != null ? incoming.mergeStateStatus() : existing.mergeStateStatus(),
                incoming.source() != null ? incoming.source() : existing.source(),
                incoming.role() != null ? incoming.role() : existing.role(),
                incoming.activity() != null ? incoming.activity() : existing.activity());
    }
}
