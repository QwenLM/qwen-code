package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/**
 * Shared read resolution for {@code ma_resource} rows backed by either {@code MYSQL_INLINE}
 * or immutable {@code OSS_OBJECT} storage.
 */
final class SessionResourceObjectReader {
    private static final String MANAGED_MESSAGE_KIND = "managed-message";

    private SessionResourceObjectReader() {
    }

    static boolean hasExternalManagedMessageCandidate(CommitTransactionRequest request) {
        List<CommitResource> resources = request == null ? null : request.resources();
        if (resources == null || resources.isEmpty()) {
            return false;
        }
        for (CommitResource resource : resources) {
            if (resource != null && resource.bytesBase64() == null
                    && MANAGED_MESSAGE_KIND.equals(resource.kind())) {
                return true;
            }
        }
        return false;
    }

    /**
     * Pre-reads {@code OSS_OBJECT} {@code managed-message} bodies needed by activity diagnostics
     * before a journal commit acquires the Session head lock or starts its transaction.
     * Any missing, mismatched, or unfinalized row is skipped here so the locked commit path
     * raises its authoritative error code.
     */
    static Map<String, byte[]> prefetchDiagnosticMessages(JdbcTemplate jdbc,
            ToolPublicationObjectStore objects, String tenantId, String workspaceId,
            String sessionId, CommitTransactionRequest request) {
        if (objects == null || !hasExternalManagedMessageCandidate(request)
                || request.recordBytesBase64() == null
                || hasCommittedCommand(jdbc, tenantId, sessionId, request)) {
            return Map.of();
        }
        Map<String, CommitResource> candidates = new HashMap<>();
        for (CommitResource resource : request.resources()) {
            if (resource != null && resource.bytesBase64() == null
                    && MANAGED_MESSAGE_KIND.equals(resource.kind())
                    && resource.resourceId() != null) {
                candidates.putIfAbsent(resource.resourceId(), resource);
            }
        }
        byte[] recordBytes;
        List<JsonNode> records;
        try {
            recordBytes = JournalStoreRows.decodeBase64(request.recordBytesBase64(),
                    ManagedSessionStoreModels.MAX_TRANSACTION_BYTES, "recordBytesBase64");
            records = ManagedExtensionRecordStore.parseRecords(recordBytes);
        } catch (RuntimeException ignored) {
            // Let JournalCommit raise the canonical request validation error.
            return Map.of();
        }
        Set<String> needed = new LinkedHashSet<>();
        for (JsonNode record : records) {
            if (record == null || !record.has("managedSession")) {
                continue;
            }
            JsonNode event = record.get("managedSession");
            if (!"message.committed".equals(event.path("kind").asText())) {
                continue;
            }
            JsonNode payload = event.path("payload");
            if (!payload.hasNonNull("diagnosticsRef")) {
                continue;
            }
            String role = payload.path("role").asText();
            if (!"assistant".equals(role) && !"tool_result".equals(role)) {
                continue;
            }
            String resourceId = payload.path("contentRef").path("resourceId").asText(null);
            if (resourceId != null && candidates.containsKey(resourceId)) {
                needed.add(resourceId);
            }
        }
        if (needed.isEmpty()) {
            return Map.of();
        }
        Map<String, byte[]> resolved = new HashMap<>();
        long prefetchedBytes = 0;
        for (String resourceId : needed) {
            CommitResource expected = candidates.get(resourceId);
            List<JournalStoreRows.ResourceRow> rows = jdbc.query(
                    "SELECT " + ManagedSchemaProjection.RESOURCE.columns()
                            + " FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                            + " AND resource_id = ?",
                    (result, index) -> JournalStoreRows.resourceRow(result),
                    tenantId, sessionId, resourceId);
            if (rows.size() != 1) {
                continue;
            }
            JournalStoreRows.ResourceRow row = rows.getFirst();
            long remainingBudget = ManagedSessionStoreModels.MAX_INLINE_TRANSACTION_BYTES - prefetchedBytes;
            if (!workspaceId.equals(row.workspaceId())
                    || !"OSS_OBJECT".equals(row.storageKind())
                    || !("PUBLISHED".equals(row.state()) || "REFERENCED".equals(row.state()))
                    || row.bytes() != null || row.objectKey() == null
                    || row.objectVersionId() != null || row.encryptionKeyId() != null
                    || row.captureState() != null || row.deletionOperation() != null
                    || !expected.kind().equals(row.kind())
                    || expected.schemaVersion() != row.schemaVersion()
                    || expected.byteLength() != row.byteLength()
                    || row.byteLength() <= ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES
                    || row.byteLength() > remainingBudget
                    || !Objects.equals(expected.digest(), row.digest())) {
                continue;
            }
            byte[] bytes = readExternalBytesOrNull(objects, row.objectKey(),
                    row.byteLength(), row.digest());
            if (bytes != null) {
                prefetchedBytes += bytes.length;
                resolved.put(resourceId, bytes);
            }
        }
        return resolved;
    }

    private static boolean hasCommittedCommand(JdbcTemplate jdbc, String tenantId,
            String sessionId, CommitTransactionRequest request) {
        if (request.operation() == null || request.commandId() == null) {
            return false;
        }
        String commandRef;
        try {
            commandRef = JournalStoreRows.commandKeyHash(request.operation(), request.commandId());
        } catch (RuntimeException ignored) {
            return false;
        }
        List<Integer> rows = jdbc.query(
                "SELECT 1 FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ?"
                        + " AND command_ref = ?",
                (result, index) -> 1, tenantId, sessionId, ManagedSchemaKeys.identity(commandRef));
        return !rows.isEmpty();
    }

    static StoredResource readExtensionResource(JdbcTemplate jdbc,
            ToolPublicationObjectStore objects, String tenantId, String sessionId,
            String resourceId) {
        JournalStoreRows.ResourceRow resource = jdbc.query(
                        "SELECT " + ManagedSchemaProjection.RESOURCE.columns()
                                + " FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                                + " AND resource_id = ? AND (state = 'REFERENCED' OR state = 'PUBLISHED')"
                                + " AND storage_kind IN ('MYSQL_INLINE', 'OSS_OBJECT')"
                                + " AND object_version_id IS NULL AND encryption_key_id IS NULL"
                                + " AND (capture_state IS NULL OR capture_state = 'VERIFIED')"
                                + " AND deletion_operation_ref IS NULL",
                        (result, row) -> JournalStoreRows.resourceRow(result),
                        tenantId, sessionId, resourceId).stream()
                .filter(SessionResourceObjectReader::isCommittedExtensionRow)
                .findFirst()
                .orElseThrow(() -> JdbcManagedExtensionRecordStore.rejected("Missing committed MCP resource."));
        byte[] bytes;
        if ("OSS_OBJECT".equals(resource.storageKind())) {
            JdbcManagedExtensionRecordStore.require(objects != null,
                    "The committed MCP resource is corrupt.");
            bytes = readExternalBytesOrNull(objects, resource.objectKey(),
                    resource.byteLength(), resource.digest());
        } else {
            bytes = resource.bytes();
        }
        JdbcManagedExtensionRecordStore.require(bytes != null
                && bytes.length == resource.byteLength()
                && JournalStoreRows.sha256(bytes).equals(resource.digest()),
                "The committed MCP resource is corrupt.");
        return new StoredResource(resource.resourceId(), resource.kind(),
                resource.schemaVersion(), resource.byteLength(),
                resource.digest(), bytes);
    }

    static StoredResource loadSideQueryResource(JdbcTemplate jdbc,
            ToolPublicationObjectStore objects, String tenantId, String sessionId,
            String resourceId, boolean shareLock) {
        var rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.RESOURCE.columns()
                        + " FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = ?" + (shareLock ? JdbcLockClauses.share(jdbc) : ""),
                (result, index) -> JournalStoreRows.resourceRow(result),
                tenantId, sessionId, resourceId);
        if (rows.size() != 1) {
            throw new ManagedAgentException(404, "side_query_resource_not_found",
                    "The side query resource was not found.");
        }
        JournalStoreRows.ResourceRow row = rows.getFirst();
        if (row.deletionOperation() != null) {
            throw sideQueryUnavailable();
        }
        byte[] bytes;
        if ("MYSQL_INLINE".equals(row.storageKind())) {
            if (!"REFERENCED".equals(row.state()) || row.bytes() == null) {
                throw sideQueryUnavailable();
            }
            bytes = row.bytes();
        } else if (!shareLock && "OSS_OBJECT".equals(row.storageKind())) {
            if (!("REFERENCED".equals(row.state()) || "PUBLISHED".equals(row.state()))
                    || row.bytes() != null || row.objectKey() == null
                    || row.objectVersionId() != null || row.encryptionKeyId() != null
                    || row.captureState() != null || objects == null) {
                throw sideQueryUnavailable();
            }
            bytes = readExternalBytesOrNull(objects, row.objectKey(),
                    row.byteLength(), row.digest());
            if (bytes == null) {
                throw sideQueryUnavailable();
            }
        } else {
            throw sideQueryUnavailable();
        }
        if (bytes.length != row.byteLength() || !JournalStoreRows.sha256(bytes).equals(row.digest())) {
            throw sideQueryUnavailable();
        }
        return new StoredResource(resourceId, row.kind(), row.schemaVersion(),
                row.byteLength(), row.digest(), bytes);
    }

    static byte[] readRelayResourceBytes(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            String tenantId, String sessionId, String resourceId) {
        List<JournalStoreRows.ResourceRow> rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.RESOURCE.columns()
                        + " FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = ? AND storage_kind IN ('MYSQL_INLINE', 'OSS_OBJECT')"
                        + " AND state = 'REFERENCED' AND deletion_operation_ref IS NULL",
                (result, index) -> JournalStoreRows.resourceRow(result),
                tenantId, sessionId, resourceId);
        return rows.isEmpty() ? null : extractRelayBytes(rows.getFirst(), objects);
    }

    static byte[] readRelayResourceBytes(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            String tenantId, String resourceId) {
        List<JournalStoreRows.ResourceRow> rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.RESOURCE.columns()
                        + " FROM ma_resource WHERE tenant_id = ? AND resource_id = ?"
                        + " AND storage_kind IN ('MYSQL_INLINE', 'OSS_OBJECT')"
                        + " AND state = 'REFERENCED' AND deletion_operation_ref IS NULL",
                (result, index) -> JournalStoreRows.resourceRow(result),
                tenantId, resourceId);
        if (rows.size() > 1) {
            throw new IllegalStateException("Resource identity requires its Session scope");
        }
        return rows.isEmpty() ? null : extractRelayBytes(rows.getFirst(), objects);
    }

    static byte[] readExternalBytes(ToolPublicationObjectStore objects, String objectKey,
            long expectedByteLength, String expectedDigest) {
        byte[] bytes;
        try (InputStream stream = objects.open(objectKey, () -> {})) {
            bytes = stream.readAllBytes();
        } catch (IOException error) {
            throw new IllegalStateException("Session resource read failed", error);
        }
        if (bytes.length != expectedByteLength
                || !JournalStoreRows.sha256(bytes).equals(expectedDigest)) {
            throw JournalStoreRows.conflict(ManagedSessionStoreModels.ERROR_RESOURCE_MISSING,
                    "The external resource object is missing or corrupt.");
        }
        return bytes;
    }

    private static byte[] readExternalBytesOrNull(ToolPublicationObjectStore objects,
            String objectKey, long expectedByteLength, String expectedDigest) {
        try {
            return readExternalBytes(objects, objectKey, expectedByteLength, expectedDigest);
        } catch (RuntimeException error) {
            return null;
        }
    }

    private static boolean isCommittedExtensionRow(JournalStoreRows.ResourceRow candidate) {
        if ("MYSQL_INLINE".equals(candidate.storageKind())) {
            return candidate.objectKey() == null
                    && ("REFERENCED".equals(candidate.state())
                            || JournalStoreRows.settledPublishedConfiguration(candidate));
        }
        return "OSS_OBJECT".equals(candidate.storageKind())
                && "REFERENCED".equals(candidate.state())
                && candidate.bytes() == null
                && candidate.objectKey() != null
                && candidate.captureState() == null;
    }

    private static byte[] extractRelayBytes(JournalStoreRows.ResourceRow row,
            ToolPublicationObjectStore objects) {
        if ("MYSQL_INLINE".equals(row.storageKind())) {
            return row.bytes();
        }
        if (objects == null || row.bytes() != null || row.objectKey() == null
                || row.objectVersionId() != null || row.encryptionKeyId() != null
                || row.captureState() != null) {
            return null;
        }
        return readExternalBytesOrNull(objects, row.objectKey(), row.byteLength(), row.digest());
    }

    private static ManagedAgentException sideQueryUnavailable() {
        return new ManagedAgentException(409, "side_query_resource_unavailable",
                "The side query resource is unavailable.");
    }
}
