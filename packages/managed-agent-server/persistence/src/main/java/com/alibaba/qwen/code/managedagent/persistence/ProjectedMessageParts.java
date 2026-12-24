package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Coalesces per-item message part projections within one materialization or rebuild transaction so
 * multiple deltas update {@code ma_message} once without re-reading revision or issuing empty
 * {@code ma_resource_ref} deletes.
 */
final class ProjectedMessageParts {
    private static final Logger LOG = LoggerFactory.getLogger(ProjectedMessageParts.class);
    static final String MANAGED_MESSAGE_PARTS_KIND = "managed-message-parts";
    private static final String DEFAULT_OSS_KEY_PREFIX = "session-resources/";

    private ProjectedMessageParts() {
    }

    static ProjectedItem load(JdbcTemplate jdbc, AgentMessageProjection projection,
            String tenantId, String sessionId, String itemId, PreparedBatch prepared) {
        List<RawProjectedItem> rows = jdbc.query(
                "SELECT parts_json, body_resource_ref, revision FROM ma_message WHERE tenant_id = ?"
                        + " AND session_id = ? AND item_id = ?",
                (row, index) -> new RawProjectedItem(row.getString(1), row.getString(2), row.getLong(3)),
                tenantId, sessionId, itemId);
        if (rows.isEmpty()) {
            return new ProjectedItem(new ArrayList<>(), false, 1, null);
        }
        RawProjectedItem raw = rows.getFirst();
        return new ProjectedItem(
                new ArrayList<>(projection.readParts(raw.partsJson(), raw.resourceRef(), tenantId, sessionId, prepared)),
                true, raw.revision(), raw.resourceRef());
    }

    static void flushPending(JdbcTemplate jdbc, AgentStoreRows storeRows,
            ToolPublicationObjectStore objects, ManagedAgentSettings settings,
            String tenantId, String sessionId, Map<String, ProjectedItem> projectedParts,
            PreparedBatch prepared) {
        if (!projectedParts.isEmpty()) {
            flush(jdbc, storeRows, objects, settings, tenantId, sessionId, projectedParts, prepared);
            projectedParts.clear();
        }
    }

    static void flush(JdbcTemplate jdbc, AgentStoreRows storeRows,
            ToolPublicationObjectStore objects, ManagedAgentSettings settings,
            String tenantId, String sessionId, Map<String, ProjectedItem> projectedParts,
            PreparedBatch prepared) {
        for (var entry : projectedParts.entrySet()) {
            String item = entry.getKey();
            ProjectedItem projected = entry.getValue();
            byte[] bytes = storeRows.writeJson(projected.toPartRecords()).getBytes(StandardCharsets.UTF_8);
            String ownerRef = ManagedIdentityRefs.ref(
                    ManagedIdentityRefs.OWNER_REF_BYTES, tenantId, sessionId, item);
            long revision = projected.revision;
            if (projected.bodyResourceRef != null) {
                ManagedProjectionResourceCollector.release(jdbc, tenantId, sessionId, "MESSAGE", ownerRef);
                jdbc.update(
                        "DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ? AND owner_kind ="
                                + " 'MESSAGE' AND owner_ref = ?",
                        tenantId, sessionId, ManagedSchemaKeys.identity(ownerRef));
            }
            String resource = bytes.length > 64 * 1024
                    ? storeLargeBody(jdbc, objects, settings, tenantId, sessionId, item, ownerRef, revision, bytes,
                            prepared)
                    : null;
            String partsJson = resource == null ? new String(bytes, StandardCharsets.UTF_8) : "[]";
            byte[] resourceRef = resource == null ? null : ManagedSchemaKeys.identity(resource);
            writeItem(jdbc, tenantId, sessionId, item, projected, partsJson, resourceRef, resource);
        }
    }

    static byte[] readBodyBytes(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            String tenantId, String sessionId, String resourceId) {
        return readBodyBytes(jdbc, objects, tenantId, sessionId, resourceId, PreparedBatch.EMPTY);
    }

    static byte[] readBodyBytes(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            String tenantId, String sessionId, String resourceId, PreparedBatch prepared) {
        byte[] prefetched = prepared.prefetchedBodies().get(resourceId);
        if (prefetched != null) {
            return prefetched;
        }
        List<StoredBody> rows = jdbc.query(
                "SELECT storage_kind, inline_bytes, object_key, byte_length, sha256 FROM ma_resource WHERE"
                        + " tenant_id = ? AND session_id = ? AND resource_id = ? AND kind = ? AND schema_version = 1"
                        + " AND state = 'REFERENCED' AND deletion_operation_ref IS NULL",
                (row, i) -> readStoredBodyRow(row),
                tenantId, sessionId, resourceId, MANAGED_MESSAGE_PARTS_KIND);
        if (rows.size() != 1) {
            throw new IllegalStateException("Message body resource is unavailable.");
        }
        StoredBody body = rows.getFirst();
        if ("OSS_OBJECT".equals(body.storageKind()) && prepared.prepared()) {
            throw new ProjectedMessageBatchPreparation.PreparedBatchDriftException();
        }
        return resolveStoredBody(objects, body);
    }

    static StoredBody readStoredBodyRow(ResultSet row) throws SQLException {
        return new StoredBody(
                row.getString("storage_kind"),
                row.getBytes("inline_bytes"),
                ManagedSchemaRows.identity(row, "object_key"),
                row.getLong("byte_length"),
                row.getString("sha256"));
    }

    static byte[] resolveStoredBody(ToolPublicationObjectStore objects, StoredBody body) {
        if ("MYSQL_INLINE".equals(body.storageKind())) {
            byte[] bytes = body.inlineBytes();
            if (body.objectKey() != null || bytes == null
                    || bytes.length != body.byteLength()
                    || !WorkspaceEvidenceResources.digest(bytes).equals(body.sha256())) {
                throw new IllegalStateException("Message body resource digest differs.");
            }
            return bytes;
        }
        if ("OSS_OBJECT".equals(body.storageKind())) {
            if (body.inlineBytes() != null || body.objectKey() == null) {
                throw new IllegalStateException("Message body resource digest differs.");
            }
            return readExternalObjectBytes(objects, body.objectKey(), body.byteLength(), body.sha256(),
                    "Message body resource is unavailable.", "Message body resource digest differs.");
        }
        throw new IllegalStateException("Message body resource is unavailable.");
    }

    static byte[] readExternalObjectBytes(ToolPublicationObjectStore objects, String objectKey,
            long expectedLength, String expectedSha256, String unavailableMessage, String mismatchMessage) {
        return readExternalObjectBytes(objects, objectKey, expectedLength, expectedSha256,
                unavailableMessage, mismatchMessage, () -> {});
    }

    static byte[] readExternalObjectBytes(ToolPublicationObjectStore objects, String objectKey,
            long expectedLength, String expectedSha256, String unavailableMessage, String mismatchMessage,
            Runnable guard) {
        if (objects == null || objectKey == null || expectedLength < 0 || expectedLength > Integer.MAX_VALUE - 1) {
            throw new IllegalStateException(unavailableMessage);
        }
        byte[] bytes;
        try (InputStream stream = objects.open(objectKey, guard)) {
            bytes = stream.readNBytes((int) expectedLength + 1);
        } catch (QueryTimeoutException timeout) {
            throw timeout;
        } catch (IOException | RuntimeException error) {
            throw new IllegalStateException(unavailableMessage, error);
        }
        if (bytes.length != expectedLength || !WorkspaceEvidenceResources.digest(bytes).equals(expectedSha256)) {
            throw new IllegalStateException(mismatchMessage);
        }
        return bytes;
    }

    static String largeBodyResourceId(String tenantId, String sessionId, String item, long revision, String digest) {
        String scopeKey = ManagedSessionStore.sessionScopeKey(tenantId, sessionId);
        String ownerHash = ManagedSchemaKeys.key(scopeKey, item);
        return "message:" + ownerHash + ":" + revision + ":" + digest;
    }

    static String newOssObjectKey(ManagedAgentSettings settings, String tenantId, String sessionId,
            String item, long revision, String digest) {
        String scopeKey = ManagedSessionStore.sessionScopeKey(tenantId, sessionId);
        String ownerHash = ManagedSchemaKeys.key(scopeKey, item);
        return ossPrefix(settings) + "message-parts/" + scopeKey + "/" + ownerHash + "/"
                + revision + "/" + digest + "/" + UUID.randomUUID();
    }

    private static String storeLargeBody(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            ManagedAgentSettings settings, String tenantId, String sessionId,
            String item, String ownerRef, long revision, byte[] bytes, PreparedBatch prepared) {
        String digest = WorkspaceEvidenceResources.digest(bytes);
        // The body resource id keeps its minted hash component: it is a
        // bounded content identity, not an index key.
        String id = largeBodyResourceId(tenantId, sessionId, item, revision, digest);
        String resource = ManagedIdentityRefs.resourceRef(tenantId, sessionId, id);
        boolean useOss = ossEnabled(settings, objects);
        if (useOss && prepared.prepared()) {
            return storePreparedOssBody(jdbc, tenantId, sessionId, ownerRef, revision, id, resource, digest, bytes,
                    prepared);
        }
        String uploadedKey = null;
        AtomicBoolean keepUploadedOnCommit = new AtomicBoolean(false);
        AtomicBoolean uploadedCleaned = new AtomicBoolean(false);
        boolean syncRegistered = false;
        if (useOss) {
            uploadedKey = newOssObjectKey(settings, tenantId, sessionId, item, revision, digest);
            if (TransactionSynchronizationManager.isSynchronizationActive()) {
                String keyToClean = uploadedKey;
                TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                    @Override
                    public void afterCompletion(int status) {
                        if (status != STATUS_COMMITTED || !keepUploadedOnCommit.get()) {
                            deleteQuietly(objects, keyToClean, uploadedCleaned);
                        }
                    }
                });
                syncRegistered = true;
            }
        }
        boolean inserted = false;
        try {
            if (useOss) {
                objects.putIfAbsent(uploadedKey, bytes);
            }
            try {
                if (useOss) {
                    insertOssResource(jdbc, tenantId, sessionId, id, bytes.length, digest, uploadedKey);
                } else {
                    jdbc.update(
                            "INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind, schema_version,"
                                    + " byte_length, sha256, storage_kind, inline_bytes, state, gmt_create,"
                                    + " last_verified_at) VALUES (?, ?, ?, 'managed-message-parts', 1, ?, ?,"
                                    + " 'MYSQL_INLINE', ?, 'REFERENCED', " + ManagedSchemaTime.SQL_NOW + ", "
                                    + ManagedSchemaTime.SQL_NOW + ")",
                            tenantId, sessionId, id, bytes.length, digest, bytes);
                }
                inserted = true;
            } catch (DuplicateKeyException duplicate) {
                if (uploadedKey != null) {
                    deleteQuietly(objects, uploadedKey, uploadedCleaned);
                }
                if (!matchesExistingBody(jdbc, objects, tenantId, sessionId, id, digest, bytes, PreparedBatch.EMPTY)) {
                    throw new IllegalStateException("Immutable message body identity differs.", duplicate);
                }
            }
            verifySameScopeAndInsertRef(jdbc, tenantId, sessionId, id, ownerRef, revision);
            if (inserted) {
                keepUploadedOnCommit.set(true);
            }
            return resource;
        } catch (RuntimeException error) {
            if (uploadedKey != null && !syncRegistered) {
                deleteQuietly(objects, uploadedKey, uploadedCleaned);
            }
            throw error;
        }
    }

    private static String storePreparedOssBody(JdbcTemplate jdbc, String tenantId, String sessionId,
            String ownerRef, long revision, String id, String resource, String digest, byte[] bytes,
            PreparedBatch prepared) {
        PreparedUpload upload = prepared.preUploaded().get(id);
        boolean inserted = false;
        if (upload != null) {
            try {
                insertOssResource(jdbc, tenantId, sessionId, id, bytes.length, digest, upload.objectKey());
                inserted = true;
            } catch (DuplicateKeyException duplicate) {
                if (!matchesExistingBody(jdbc, null, tenantId, sessionId, id, digest, bytes, prepared)) {
                    throw new IllegalStateException("Immutable message body identity differs.", duplicate);
                }
            }
        } else if (prepared.verifiedExisting().containsKey(id)) {
            if (!matchesExistingBody(jdbc, null, tenantId, sessionId, id, digest, bytes, prepared)) {
                throw new IllegalStateException("Immutable message body identity differs.");
            }
        } else {
            // Existing MYSQL_INLINE duplicate or concurrent revision drift; check existing row without OSS I/O.
            ExistingMatch match = inspectExistingBody(jdbc, null, tenantId, sessionId, id, digest, bytes, prepared);
            if (match == ExistingMatch.ABSENT) {
                throw new ProjectedMessageBatchPreparation.PreparedBatchDriftException();
            }
            if (match == ExistingMatch.MISMATCH) {
                throw new IllegalStateException("Immutable message body identity differs.");
            }
        }
        verifySameScopeAndInsertRef(jdbc, tenantId, sessionId, id, ownerRef, revision);
        if (inserted && upload != null) {
            if (TransactionSynchronizationManager.isSynchronizationActive()) {
                TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        upload.committed().set(true);
                    }
                });
            } else {
                upload.committed().set(true);
            }
        }
        return resource;
    }

    private static void insertOssResource(JdbcTemplate jdbc, String tenantId, String sessionId,
            String id, int length, String digest, String objectKey) {
        jdbc.update(
                "INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind, schema_version,"
                        + " byte_length, sha256, storage_kind, object_key, state, gmt_create,"
                        + " last_verified_at) VALUES (?, ?, ?, 'managed-message-parts', 1, ?, ?,"
                        + " 'OSS_OBJECT', ?, 'REFERENCED', " + ManagedSchemaTime.SQL_NOW + ", "
                        + ManagedSchemaTime.SQL_NOW + ")",
                tenantId, sessionId, id, length, digest, ManagedSchemaKeys.identity(objectKey));
    }

    private static void verifySameScopeAndInsertRef(JdbcTemplate jdbc, String tenantId, String sessionId,
            String id, String ownerRef, long revision) {
        // The minted id embeds this Session's scope hash, so the same id
        // under another scope means the immutable row was moved: the raw
        // unique key no longer conflicts, but the identity still differs.
        Integer foreign = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource WHERE resource_id = ?"
                        + " AND (tenant_id <> ? OR session_id <> ?)",
                Integer.class, id, tenantId, sessionId);
        if (foreign != null && foreign > 0) {
            throw new IllegalStateException("Immutable message body identity differs.");
        }
        jdbc.update(
                "INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, tenant_id, session_id,"
                        + " resource_id, gmt_create) VALUES ('MESSAGE', ?, ?, ?, ?, ?, "
                        + ManagedSchemaTime.SQL_NOW + ")",
                ManagedSchemaKeys.identity(ownerRef), revision, tenantId, sessionId, id);
    }

    private static boolean matchesExistingBody(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            String tenantId, String sessionId, String id, String digest, byte[] bytes, PreparedBatch prepared) {
        return inspectExistingBody(jdbc, objects, tenantId, sessionId, id, digest, bytes, prepared)
                == ExistingMatch.MATCH;
    }

    private static ExistingMatch inspectExistingBody(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            String tenantId, String sessionId, String id, String digest, byte[] bytes, PreparedBatch prepared) {
        List<ExistingBody> rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.RESOURCE.columns()
                        + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ? FOR UPDATE",
                (row, index) -> new ExistingBody(
                        row.getString("tenant_id"),
                        row.getString("session_id"),
                        row.getString("resource_id"),
                        row.getString("kind"),
                        row.getInt("schema_version"),
                        row.getLong("byte_length"),
                        row.getString("sha256"),
                        row.getString("storage_kind"),
                        row.getBytes("inline_bytes"),
                        ManagedSchemaRows.identity(row, "object_key"),
                        row.getString("state"),
                        ManagedSchemaRows.identity(row, "deletion_operation_ref"),
                        row.getString("publication_id"),
                        ManagedSchemaRows.identity(row, "object_version_id"),
                        ManagedSchemaRows.identity(row, "encryption_key_id")),
                tenantId, sessionId, id);
        if (rows.size() != 1) {
            return ExistingMatch.ABSENT;
        }
        ExistingBody existing = rows.getFirst();
        if (!tenantId.equals(existing.tenantId())
                || !sessionId.equals(existing.sessionId())
                || !id.equals(existing.resourceId())
                || !MANAGED_MESSAGE_PARTS_KIND.equals(existing.kind())
                || existing.schemaVersion() != 1
                || existing.byteLength() != bytes.length
                || !digest.equals(existing.sha256())
                || !"REFERENCED".equals(existing.state())
                || existing.deletionOperationRef() != null
                || existing.publicationId() != null
                || existing.objectVersionId() != null
                || existing.encryptionKeyId() != null) {
            return ExistingMatch.MISMATCH;
        }
        if ("MYSQL_INLINE".equals(existing.storageKind())) {
            return existing.objectKey() == null && Arrays.equals(bytes, existing.inlineBytes())
                    ? ExistingMatch.MATCH : ExistingMatch.MISMATCH;
        }
        if ("OSS_OBJECT".equals(existing.storageKind())
                && existing.inlineBytes() == null
                && existing.objectKey() != null) {
            if (prepared.prepared()) {
                VerifiedExistingBody verified = prepared.verifiedExisting().get(id);
                if (verified == null || !existing.objectKey().equals(verified.objectKey())) {
                    throw new ProjectedMessageBatchPreparation.PreparedBatchDriftException(
                            new ProjectedMessageBatchPreparation.ExistingOssCheck(
                                    id, existing.objectKey(), bytes.length, digest));
                }
                return verified.bytes() != null && Arrays.equals(bytes, verified.bytes())
                        ? ExistingMatch.MATCH : ExistingMatch.MISMATCH;
            }
            try {
                byte[] stored = readExternalObjectBytes(objects, existing.objectKey(),
                        bytes.length, digest, "unavailable", "mismatch");
                return Arrays.equals(bytes, stored) ? ExistingMatch.MATCH : ExistingMatch.MISMATCH;
            } catch (IllegalStateException unavailable) {
                return ExistingMatch.MISMATCH;
            }
        }
        return ExistingMatch.MISMATCH;
    }

    private enum ExistingMatch {
        ABSENT,
        MATCH,
        MISMATCH
    }

    static boolean ossEnabled(ManagedAgentSettings settings, ToolPublicationObjectStore objects) {
        var resources = settings == null ? null : settings.getSessionResources();
        return resources != null && resources.isEnabled() && objects != null;
    }

    private static String ossPrefix(ManagedAgentSettings settings) {
        var resources = settings == null ? null : settings.getSessionResources();
        String raw = resources == null ? null : resources.getOssKeyPrefix();
        if (raw == null || raw.isBlank()) {
            return DEFAULT_OSS_KEY_PREFIX;
        }
        String trimmed = raw.trim();
        return trimmed.endsWith("/") ? trimmed : trimmed + "/";
    }

    static void deleteQuietly(ToolPublicationObjectStore objects, String objectKey, AtomicBoolean cleaned) {
        if (objects == null || objectKey == null || cleaned.get()) {
            return;
        }
        try {
            objects.deleteIfPresent(objectKey);
            cleaned.set(true);
        } catch (RuntimeException error) {
            LOG.warn("Best-effort cleanup of uncommitted message body object {} failed", objectKey, error);
        }
    }

    record StoredBody(String storageKind, byte[] inlineBytes, String objectKey,
            long byteLength, String sha256) {}

    record PreparedUpload(String resourceId, String objectKey, AtomicBoolean committed, AtomicBoolean cleaned) {}

    record VerifiedExistingBody(String objectKey, byte[] bytes) {}

    record PreparedBatch(
            boolean prepared,
            long expectedCoveredSequence,
            long throughSequence,
            Map<String, byte[]> prefetchedBodies,
            Map<String, PreparedUpload> preUploaded,
            Map<String, VerifiedExistingBody> verifiedExisting) {
        static final PreparedBatch EMPTY = new PreparedBatch(false, -1L, -1L, Map.of(), Map.of(), Map.of());
    }

    private record RawProjectedItem(String partsJson, String resourceRef, long revision) {}

    private record ExistingBody(String tenantId, String sessionId, String resourceId, String kind,
            int schemaVersion, long byteLength, String sha256, String storageKind, byte[] inlineBytes,
            String objectKey, String state, String deletionOperationRef, String publicationId,
            String objectVersionId, String encryptionKeyId) {}

    private static void writeItem(JdbcTemplate jdbc, String tenantId, String sessionId, String item,
            ProjectedItem projected, String partsJson, byte[] resourceRef, String resource) {
        if (!projected.exists) {
            jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type,"
                            + " item_role, item_status, attributes_json, parts_json, body_resource_ref,"
                            + " first_sequence, last_sequence, gmt_create, gmt_modified, revision)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?)",
                    tenantId, sessionId, item, projected.turnId, projected.type, projected.role, projected.status,
                    partsJson, resourceRef, projected.firstSequence, projected.lastSequence, projected.createdAt,
                    projected.updatedAt, projected.revision);
            projected.exists = true;
            projected.bodyResourceRef = resource;
            return;
        }
        int changed;
        if (projected.pendingWrite && projected.updateBounds) {
            changed = jdbc.update("UPDATE ma_message SET first_sequence = ?, last_sequence = ?, gmt_create = ?,"
                            + " gmt_modified = ?, item_status = ?,"
                            + (projected.resetAttributes ? " attributes_json = '{}'," : "")
                            + " revision = ?, parts_json = ?, body_resource_ref = ?"
                            + " WHERE tenant_id = ? AND session_id = ? AND item_id = ?",
                    projected.firstSequence, projected.lastSequence, projected.createdAt, projected.updatedAt,
                    projected.status, projected.revision, partsJson, resourceRef, tenantId, sessionId, item);
        } else if (projected.pendingWrite) {
            changed = jdbc.update("UPDATE ma_message SET item_status = ?, attributes_json = '{}', last_sequence = ?,"
                            + " gmt_modified = ?, revision = ?, parts_json = ?, body_resource_ref = ?"
                            + " WHERE tenant_id = ? AND session_id = ? AND item_id = ?",
                    projected.status, projected.lastSequence, projected.updatedAt, projected.revision,
                    partsJson, resourceRef, tenantId, sessionId, item);
        } else {
            changed = jdbc.update("UPDATE ma_message SET parts_json = ?, body_resource_ref = ?"
                            + " WHERE tenant_id = ? AND session_id = ? AND item_id = ?",
                    partsJson, resourceRef, tenantId, sessionId, item);
        }
        if (changed != 1) {
            throw new IllegalStateException("Message disappeared during locked projection.");
        }
        projected.bodyResourceRef = resource;
    }

    static final class ProjectedItem {
        private final List<MutablePart> parts;
        boolean exists;
        long revision;
        String bodyResourceRef;
        boolean pendingWrite;
        boolean updateBounds;
        boolean resetAttributes;
        String turnId;
        String type;
        String role;
        String status;
        long firstSequence;
        long lastSequence;
        long createdAt;
        long updatedAt;

        ProjectedItem(List<ItemPartRecord> initialParts, boolean exists, long revision, String bodyResourceRef) {
            this.parts = new ArrayList<>(initialParts.size());
            for (ItemPartRecord part : initialParts) {
                this.parts.add(new MutablePart(part));
            }
            this.exists = exists;
            this.revision = revision;
            this.bodyResourceRef = bodyResourceRef;
        }

        boolean isEmpty() {
            return parts.isEmpty();
        }

        String firstPartIdOfType(String partType) {
            for (MutablePart part : parts) {
                if (partType.equals(part.type)) {
                    return part.partId;
                }
            }
            return null;
        }

        void changePart(EventRecord event, String partId, String partType, String text, boolean append) {
            for (MutablePart part : parts) {
                if (partId.equals(part.partId)) {
                    part.apply(event, partType, text, append);
                    return;
                }
            }
            parts.add(new MutablePart(partId, partType, text,
                    event.sequence(), event.sequence(), event.createdAt(), event.createdAt(), 1));
        }

        List<ItemPartRecord> toPartRecords() {
            List<ItemPartRecord> records = new ArrayList<>(parts.size());
            for (MutablePart part : parts) {
                records.add(part.toRecord());
            }
            return records;
        }

        long minFirstSequence() {
            long min = parts.getFirst().firstSequence;
            for (int index = 1; index < parts.size(); index++) {
                min = Math.min(min, parts.get(index).firstSequence);
            }
            return min;
        }

        long maxLastSequence() {
            long max = parts.getFirst().lastSequence;
            for (int index = 1; index < parts.size(); index++) {
                max = Math.max(max, parts.get(index).lastSequence);
            }
            return max;
        }

        long minCreatedAt() {
            long min = parts.getFirst().createdAt;
            for (int index = 1; index < parts.size(); index++) {
                min = Math.min(min, parts.get(index).createdAt);
            }
            return min;
        }

        long maxUpdatedAt() {
            long max = parts.getFirst().updatedAt;
            for (int index = 1; index < parts.size(); index++) {
                max = Math.max(max, parts.get(index).updatedAt);
            }
            return max;
        }

        void recordTextDelta(EventRecord event) {
            if (!exists && !pendingWrite) {
                firstSequence = event.sequence();
                createdAt = event.createdAt();
            } else {
                revision++;
            }
            pendingWrite = true;
            resetAttributes = true;
            turnId = event.turnId();
            type = "message";
            role = "assistant";
            status = "in_progress";
            lastSequence = event.sequence();
            updatedAt = event.createdAt();
        }

        void applyRebuild(String rebuildTurnId, long first, long last, long created, long updated, String nextStatus) {
            turnId = rebuildTurnId;
            type = "message";
            role = "assistant";
            firstSequence = first;
            lastSequence = last;
            createdAt = created;
            updatedAt = updated;
            status = nextStatus;
            revision++;
            pendingWrite = true;
            updateBounds = true;
        }
    }

    private static final class MutablePart {
        private final String partId;
        private String type;
        private StringBuilder text;
        private final long firstSequence;
        private long lastSequence;
        private final long createdAt;
        private long updatedAt;
        private long revision;

        private MutablePart(ItemPartRecord record) {
            this(record.partId(), record.type(), record.text(),
                    record.firstSequence(), record.lastSequence(),
                    record.createdAt(), record.updatedAt(), record.revision());
        }

        private MutablePart(String partId, String type, String text, long firstSequence,
                long lastSequence, long createdAt, long updatedAt, long revision) {
            this.partId = partId;
            this.type = type;
            this.text = text == null ? null : new StringBuilder(text);
            this.firstSequence = firstSequence;
            this.lastSequence = lastSequence;
            this.createdAt = createdAt;
            this.updatedAt = updatedAt;
            this.revision = revision;
        }

        private void apply(EventRecord event, String nextType, String nextText, boolean append) {
            this.type = nextType;
            if (append) {
                if (this.text == null) {
                    this.text = new StringBuilder("null").append(nextText);
                } else {
                    this.text.append(nextText);
                }
            } else {
                this.text = nextText == null ? null : new StringBuilder(nextText);
            }
            this.lastSequence = event.sequence();
            this.updatedAt = event.createdAt();
            this.revision++;
        }

        private ItemPartRecord toRecord() {
            return new ItemPartRecord(partId, type, text == null ? null : text.toString(),
                    firstSequence, lastSequence, createdAt, updatedAt, revision);
        }
    }
}
