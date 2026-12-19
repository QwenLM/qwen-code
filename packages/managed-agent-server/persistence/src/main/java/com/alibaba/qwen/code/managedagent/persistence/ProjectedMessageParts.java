package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

/**
 * Coalesces per-item message part projections within one materialization or rebuild transaction so
 * multiple deltas update {@code ma_message} once without re-reading revision or issuing empty
 * {@code ma_resource_ref} deletes.
 */
final class ProjectedMessageParts {
    private ProjectedMessageParts() {
    }

    static ProjectedItem load(JdbcTemplate jdbc, AgentMessageProjection projection,
            String tenantId, String sessionId, String itemId) {
        List<ProjectedItem> rows = jdbc.query(
                "SELECT parts_json, body_resource_ref, revision FROM ma_message WHERE tenant_id = ?"
                        + " AND session_id = ? AND item_id = ?",
                (row, index) -> {
                    String resourceRef = row.getString(2);
                    return new ProjectedItem(
                            new ArrayList<>(projection.readParts(row.getString(1), resourceRef, tenantId, sessionId)),
                            true, row.getLong(3), resourceRef);
                },
                tenantId, sessionId, itemId);
        return rows.isEmpty() ? new ProjectedItem(new ArrayList<>(), false, 1, null) : rows.getFirst();
    }

    static void flushPending(JdbcTemplate jdbc, AgentStoreRows storeRows,
            String tenantId, String sessionId, Map<String, ProjectedItem> projectedParts) {
        if (!projectedParts.isEmpty()) {
            flush(jdbc, storeRows, tenantId, sessionId, projectedParts);
            projectedParts.clear();
        }
    }

    static void flush(JdbcTemplate jdbc, AgentStoreRows storeRows,
            String tenantId, String sessionId, Map<String, ProjectedItem> projectedParts) {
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
                    ? storeLargeBody(jdbc, tenantId, sessionId, item, ownerRef, revision, bytes) : null;
            String partsJson = resource == null ? new String(bytes, StandardCharsets.UTF_8) : "[]";
            byte[] resourceRef = resource == null ? null : ManagedSchemaKeys.identity(resource);
            writeItem(jdbc, tenantId, sessionId, item, projected, partsJson, resourceRef, resource);
        }
    }

    private static String storeLargeBody(JdbcTemplate jdbc, String tenantId, String sessionId,
            String item, String ownerRef, long revision, byte[] bytes) {
        String digest = WorkspaceEvidenceResources.digest(bytes);
        // The body resource id keeps its minted hash component: it is a
        // bounded content identity, not an index key.
        String ownerHash = ManagedSchemaKeys.key(
                ManagedSessionStore.sessionScopeKey(tenantId, sessionId), item);
        String id = "message:" + ownerHash + ":" + revision + ":" + digest;
        String resource = ManagedIdentityRefs.resourceRef(tenantId, sessionId, id);
        try {
            jdbc.update(
                    "INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind, schema_version, byte_length,"
                            + " sha256, storage_kind, inline_bytes, state, gmt_create, last_verified_at) VALUES"
                            + " (?, ?, ?, 'managed-message-parts', 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', "
                            + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                    tenantId, sessionId, id, bytes.length, digest, bytes);
        } catch (DuplicateKeyException duplicate) {
            List<Boolean> matching = jdbc.query(
                    "SELECT " + ManagedSchemaProjection.RESOURCE.columns()
                            + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ? FOR UPDATE",
                    (row, index) -> tenantId.equals(row.getString("tenant_id"))
                            && sessionId.equals(row.getString("session_id"))
                            && id.equals(row.getString("resource_id"))
                            && "managed-message-parts".equals(row.getString("kind"))
                            && row.getInt("schema_version") == 1
                            && row.getLong("byte_length") == bytes.length
                            && digest.equals(row.getString("sha256"))
                            && Arrays.equals(bytes, row.getBytes("inline_bytes"))
                            && "MYSQL_INLINE".equals(row.getString("storage_kind"))
                            && "REFERENCED".equals(row.getString("state"))
                            && row.getString("deletion_operation_ref") == null
                            && row.getString("publication_id") == null
                            && row.getString("object_key") == null
                            && row.getString("object_version_id") == null
                            && row.getString("encryption_key_id") == null,
                    tenantId, sessionId, id);
            if (matching.size() != 1 || !matching.getFirst()) {
                throw new IllegalStateException("Immutable message body identity differs.", duplicate);
            }
        }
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
        return resource;
    }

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
