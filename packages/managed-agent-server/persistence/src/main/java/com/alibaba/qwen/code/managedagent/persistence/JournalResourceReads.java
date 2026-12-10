package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;

final class JournalResourceReads {
    private final JournalFencing fencing;
    private final JournalStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final ToolPublicationObjectStore publicationObjects;
    private final ToolPublicationRetentionStore outputRetention;

    JournalResourceReads(JournalFencing fencing,
            JournalStoreRows storeRows,
            JdbcTemplate jdbc,
            ToolPublicationObjectStore publicationObjects,
            ToolPublicationRetentionStore outputRetention) {
        this.fencing = fencing;
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.publicationObjects = publicationObjects;
        this.outputRetention = outputRetention;
    }

    StoredResource readResource(String tenantId, String workspaceId,
            String sessionId, String resourceId, String writerToken) {
        return readResource(tenantId, workspaceId, sessionId, resourceId, writerToken, true);
    }

    StoredResource readSnapshotResource(String tenantId, String workspaceId, String sessionId,
            String resourceId, String writerToken) {
        return readResource(tenantId, workspaceId, sessionId, resourceId, writerToken, false);
    }

    StoredResource readResource(String tenantId, String workspaceId,
            String sessionId, String resourceId, String writerToken, boolean updateVerification) {
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        fencing.requireCredential(tenantId, workspaceId, sessionId, writerToken);
        if (updateVerification && ManagedNativeJournalSnapshots.isSnapshotId(resourceId)) {
            throw JournalStoreRows.invalid("Native snapshot resources require the journal-snapshots read API.");
        }
        JournalStoreRows.validateStableId(resourceId, "resourceId");
        JournalStoreRows.HeadRow head = storeRows.requireHead(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, workspaceId, sessionId);
        fencing.requireReadGrant(head, writerToken);
        try (var lease = outputRetention.read(tenantId, sessionId)) {
            JournalStoreRows.ResourceRow resource = storeRows.findResource(tenantId, sessionId, resourceId, LockMode.NONE);
            if (resource == null) {
                throw new ManagedAgentException(404,
                        ManagedSessionStoreModels.ERROR_RESOURCE_NOT_FOUND,
                        "The Managed Session resource does not exist.");
            }
            JournalStoreRows.requireResourceScope(resource, tenantId, workspaceId, sessionId,
                    resourceId);
            storeRows.verifyStoredResource(resource);
            if (updateVerification) {
                jdbc.update("UPDATE ma_resource SET"
                            + " last_verified_at = ? WHERE tenant_id = ? AND session_id = ?"
                            + " AND resource_id = ?",
                        storeRows.databaseNow(), tenantId, sessionId, resourceId);
            }
            byte[] bytes = "TOOL_PUBLICATION".equals(resource.storageKind())
                    ? readPublicationObject(resource, lease, updateVerification)
                    : "OSS_OBJECT".equals(resource.storageKind())
                            ? readSessionObject(resource) : resource.bytes();
            var result = new StoredResource(resource.resourceId(), resource.kind(),
                    resource.schemaVersion(), resource.byteLength(),
                    resource.digest(), bytes);
            lease.check();
            return result;
        }
    }

    private byte[] readSessionObject(JournalStoreRows.ResourceRow resource) {
        byte[] bytes;
        try (InputStream stream = publicationObjects.open(resource.objectKey(), () -> {})) {
            bytes = stream.readAllBytes();
        } catch (IOException error) {
            throw new IllegalStateException("Session resource read failed", error);
        }
        if (bytes.length != resource.byteLength()
                || !JournalStoreRows.sha256(bytes).equals(resource.digest())) {
            throw JournalStoreRows.conflict(ManagedSessionStoreModels.ERROR_RESOURCE_MISSING,
                    "The external resource object is missing or corrupt.");
        }
        return bytes;
    }

    StoredResource readOwnerResource(
            String tenantId,
            String workspaceId,
            String sessionId,
            String resourceId,
            String writerToken) {
        if (ManagedNativeJournalSnapshots.isSnapshotId(resourceId)) {
            fencing.requireCredential(tenantId, workspaceId, sessionId, writerToken);
            throw JournalStoreRows.invalid("Native snapshot resources require the journal-snapshots read API.");
        }
        requireFreshOwnerRead();
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        fencing.requireCredential(tenantId, workspaceId, sessionId, writerToken);
        JournalStoreRows.validateStableId(resourceId, "resourceId");
        JournalStoreRows.HeadRow head = storeRows.requireHead(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, workspaceId, sessionId);
        fencing.requireReadGrant(head, writerToken);
        JournalStoreRows.ResourceRow row = storeRows.findResource(tenantId, sessionId, resourceId, LockMode.NONE);
        if (row == null || !"MYSQL_INLINE".equals(row.storageKind())) {
            return readResource(tenantId, workspaceId, sessionId, resourceId, writerToken);
        }
        JournalStoreRows.requireResourceScope(row, tenantId, workspaceId, sessionId, resourceId);
        storeRows.verifyStoredResource(row);
        // The row carried the whole body, so no read lease has to hold off its collection.
        ToolPublicationRetentionStore.requireLive(jdbc, tenantId, sessionId);
        return new StoredResource(resourceId, row.kind(), row.schemaVersion(), row.byteLength(), row.digest(), row.bytes());
    }

    List<StoredResource> readOwnerMessageBatch(String tenantId, String workspaceId,
            String sessionId, List<String> resourceIds, String writerToken) {
        requireFreshOwnerRead();
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        fencing.requireCredential(tenantId, workspaceId, sessionId, writerToken);
        if (resourceIds.isEmpty() || resourceIds.size() > ManagedSessionStoreModels.MAX_MESSAGE_READ_BATCH
                || new HashSet<>(resourceIds).size() != resourceIds.size()) {
            throw JournalStoreRows.invalid("Message resource batch has an invalid size or duplicate IDs.");
        }
        for (String id : resourceIds) {
            JournalStoreRows.validateStableId(id, "resourceId");
            if (ManagedNativeJournalSnapshots.isSnapshotId(id)) {
                throw JournalStoreRows.invalid("Native snapshot resources require the journal-snapshots read API.");
            }
        }
        JournalStoreRows.HeadRow head = storeRows.requireHead(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, workspaceId, sessionId);
        fencing.requireReadGrant(head, writerToken);
        String predicate = "tenant_id = ? AND session_id = ? AND resource_id IN ("
                + String.join(",", Collections.nCopies(resourceIds.size(), "?")) + ")";
        var keys = new ArrayList<String>(resourceIds.size() + 2);
        keys.add(tenantId);
        keys.add(sessionId);
        keys.addAll(resourceIds);
        var byId = new HashMap<String, JournalStoreRows.ResourceRow>();
        findMessageBatch(predicate, keys.toArray())
                .forEach(row -> byId.put(row.resourceId(), row));
        var result = new ArrayList<StoredResource>(resourceIds.size());
        for (String id : resourceIds) {
            var row = byId.get(id);
            if (row == null) {
                throw new ManagedAgentException(404, ManagedSessionStoreModels.ERROR_RESOURCE_NOT_FOUND,
                        "The Managed Session resource does not exist.");
            }
            JournalStoreRows.requireResourceScope(row, tenantId, workspaceId, sessionId, id);
            if (!"managed-message".equals(row.kind()) || !"MYSQL_INLINE".equals(row.storageKind())
                    || row.byteLength() > ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES) {
                throw JournalStoreRows.conflict(ManagedSessionStoreModels.ERROR_MESSAGE_READ_BATCH_UNSUPPORTED,
                        "The batch requires inline Managed message resources.");
            }
            storeRows.verifyStoredResource(row);
            result.add(new StoredResource(id, row.kind(), row.schemaVersion(), row.byteLength(), row.digest(), row.bytes()));
        }
        ToolPublicationRetentionStore.requireLive(jdbc, tenantId, sessionId);
        return result;
    }

    private List<JournalStoreRows.ResourceRow> findMessageBatch(String predicate, Object[] keys) {
        // Bound blob materialization even if the requested ID names a large or corrupt resource.
        String columns = ManagedSchemaProjection.RESOURCE.columns().replace("inline_bytes",
                "CASE WHEN OCTET_LENGTH(inline_bytes) <= " + ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES
                        + " THEN inline_bytes END AS inline_bytes");
        return jdbc.query("SELECT " + columns + " FROM ma_resource WHERE " + predicate,
                (result, row) -> JournalStoreRows.resourceRow(result), keys);
    }

    private void requireFreshOwnerRead() {
        if (TransactionSynchronizationManager
                        .isActualTransactionActive()
                || TransactionSynchronizationManager
                        .hasResource(jdbc.getDataSource())) {
            throw new IllegalStateException(
                    "Owner resource reads require a fresh transaction boundary");
        }
    }

    InputStream guardedPublicationResource(JournalStoreRows.ResourceRow resource, ToolPublicationRetentionStore.ReadLease lease) {
        lease.requireScope(resource.tenantId(), resource.sessionId());
        var rows = jdbc.queryForList("SELECT scope_ref, publication_id FROM ma_resource"
                + " WHERE scope_ref = ? AND resource_id = ? AND object_key = ?",
                ManagedSchemaKeys.identity(ManagedIdentityRefs.publicationScopeRef(
                        resource.tenantId(), resource.workspaceId(), resource.sessionId())),
                resource.resourceId(), resource.objectKey());
        if (rows.size() != 1) {
            throw JournalStoreRows.resourceCorrupt();
        }
        return outputRetention.open(resource.objectKey(), publicationObjects, lease, () -> {});
    }

    byte[] readPublicationObject(JournalStoreRows.ResourceRow resource, ToolPublicationRetentionStore.ReadLease lease, boolean quarantine) {
        if (publicationObjects == null) {
            throw JournalStoreRows.resourceCorrupt();
        }
        try (InputStream stream = guardedPublicationResource(resource, lease)) {
            byte[] bytes = stream.readNBytes(Math.toIntExact(resource.byteLength()) + 1);
            if (bytes.length != resource.byteLength()
                    || !JournalStoreRows.sha256(bytes).equals(resource.digest())) {
                var error = JournalStoreRows.resourceCorrupt();
                try {
                    if (quarantine) {
                        outputRetention.quarantineResource(
                                ManagedIdentityRefs.publicationScopeRef(
                                        resource.tenantId(), resource.workspaceId(), resource.sessionId()),
                                resource.resourceId(), resource.objectKey());
                    }
                } catch (RuntimeException cleanup) {
                    error.addSuppressed(cleanup);
                }
                throw error;
            }
            return bytes;
        } catch (IOException error) {
            throw new IllegalStateException("Tool publication object read failed", error);
        }
    }
}
