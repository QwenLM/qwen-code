package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Server-proxied OSS externalization of oversized private Session resources (D2).
 *
 * <p>The allocation row in {@code ma_resource} is the durable idempotency record: its unique
 * business key plus digest/length comparison give replay and conflict semantics without a
 * separate receipt. Upload and read are proxied by the server because
 * {@link ToolPublicationObjectStore} exposes no presign operation; integrity is verified at
 * finalize and again on every external read.
 */
@Service
public class JdbcSessionResourceObjects {
    private final JdbcTemplate jdbc;
    private final ToolPublicationObjectStore objects;
    private final ManagedAgentSettings settings;
    private final TransactionTemplate finalizeTx;
    private final TransactionTemplate quarantineTx;

    public JdbcSessionResourceObjects(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            ManagedAgentSettings settings) {
        this(jdbc, objects, settings, new DataSourceTransactionManager(jdbc.getDataSource()));
    }

    private JdbcSessionResourceObjects(JdbcTemplate jdbc, ToolPublicationObjectStore objects,
            ManagedAgentSettings settings, @Nullable PlatformTransactionManager manager) {
        PlatformTransactionManager resolved = manager != null
                ? manager : new DataSourceTransactionManager(jdbc.getDataSource());
        this.jdbc = jdbc;
        this.objects = objects;
        this.settings = settings;
        // finalize and quarantine commit in REQUIRES_NEW transactions so the final state update
        // and any fail-closed digest-mismatch quarantine survive a surrounding rollback.
        this.finalizeTx = new TransactionTemplate(resolved);
        this.finalizeTx.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        this.finalizeTx.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        this.quarantineTx = new TransactionTemplate(resolved);
        this.quarantineTx.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        this.quarantineTx.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
    }

    @Autowired
    public JdbcSessionResourceObjects(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            ObjectProvider<ToolPublicationObjectStore> objects, ManagedAgentSettings settings,
            @Qualifier("managedAgentTransactionManager") @Nullable PlatformTransactionManager manager) {
        this(jdbc, objects.getIfAvailable(), settings, manager);
    }

    public record AllocateRequest(String workspaceId, String writerId, long writerGeneration,
            String resourceId, String kind, int schemaVersion, long byteLength, String digest) { }

    public record Allocation(String resourceId, String objectKey, long byteLength, String digest) { }

    public boolean isEnabled() {
        ManagedAgentSettings.SessionResources config = settings == null ? null : settings.getSessionResources();
        return config != null && config.isEnabled() && objects != null;
    }

    private ManagedAgentSettings.SessionResources config() {
        ManagedAgentSettings.SessionResources config = settings.getSessionResources();
        if (config == null || !config.isEnabled()) {
            throw new ManagedAgentException(501, ManagedSessionStoreModels.ERROR_OSS_DISABLED,
                    "Session resource OSS storage is disabled.");
        }
        return config;
    }

    private ToolPublicationObjectStore store() {
        if (objects == null) {
            throw new ManagedAgentException(501, ManagedSessionStoreModels.ERROR_OSS_DISABLED,
                    "Session resource OSS storage requires a configured object store.");
        }
        return objects;
    }

    /** Body resolution for external reads; the caller has already authorized the writer. */
    public ManagedSessionStoreModels.StoredResource readExternal(String tenantId,
            String workspaceId, String sessionId, String resourceId) {
        config();
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT kind, schema_version, byte_length, sha256, object_key FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND storage_kind ="
                        + " 'OSS_OBJECT' AND state IN ('PUBLISHED', 'REFERENCED')",
                tenantId, sessionId, resourceId);
        if (rows.isEmpty()) {
            throw new ManagedAgentException(404, ManagedSessionStoreModels.ERROR_RESOURCE_NOT_FOUND,
                    "The Managed Session resource does not exist.");
        }
        Map<String, Object> row = rows.getFirst();
        byte[] bytes;
        try (InputStream stream = store().open(text(row.get("object_key")), () -> {})) {
            bytes = stream.readAllBytes();
        } catch (IOException error) {
            throw new IllegalStateException("Session resource read failed", error);
        }
        if (bytes.length != ((Number) row.get("byte_length")).longValue()
                || !JournalStoreRows.sha256(bytes).equals(row.get("sha256"))) {
            throw JournalStoreRows.conflict(ManagedSessionStoreModels.ERROR_RESOURCE_MISSING,
                    "The external resource object is missing or corrupt.");
        }
        return new ManagedSessionStoreModels.StoredResource(resourceId,
                text(row.get("kind")), ((Number) row.get("schema_version")).intValue(),
                bytes.length, text(row.get("sha256")), bytes);
    }

    @Transactional(transactionManager = "managedAgentTransactionManager",
            isolation = Isolation.READ_COMMITTED)
    public Allocation allocate(String tenantId, String sessionId, AllocateRequest request) {
        ManagedAgentSettings.SessionResources config = config();
        JournalStoreRows.validateStableId(request.resourceId(), "resourceId", 256);
        JournalStoreRows.validateStableId(request.kind(), "resource kind");
        JournalStoreRows.validateDigest(request.digest(), "resource digest", false);
        if (request.schemaVersion() < 1 || request.byteLength() < 0) {
            throw JournalStoreRows.invalid("Resource version or length is invalid.");
        }
        int cap = ManagedSessionStoreModels.inlineResourceBytes(request.kind());
        if (request.byteLength() <= cap) {
            throw JournalStoreRows.invalid("Resource fits inline storage; allocate is only for"
                    + " oversized resources.");
        }
        if (request.byteLength() > ManagedSessionStoreModels.MAX_INLINE_TRANSACTION_BYTES) {
            throw JournalStoreRows.payloadTooLarge("Resource exceeds its byte limit.");
        }
        // The OSS object path below is scoped by tenant/Session; reads resolve
        // the stored object_key, so this naming identity is not a schema key.
        Allocation replay = replayAllocation(tenantId, sessionId, request, false);
        if (replay != null) {
            return replay;
        }
        String objectKey = config.getOssKeyPrefix() + tenantId + "/" + sessionId + "/"
                + request.resourceId() + "/" + UUID.randomUUID();
        long now = System.currentTimeMillis();
        try {
            jdbc.update("INSERT INTO ma_resource (tenant_id,"
                            + " workspace_id, session_id, resource_id, kind, schema_version,"
                            + " byte_length, sha256, storage_kind, object_key, state, gmt_create)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OSS_OBJECT', ?, 'ALLOCATED', ?)",
                    tenantId, request.workspaceId(), sessionId, request.resourceId(), request.kind(),
                    request.schemaVersion(), request.byteLength(), request.digest(), objectKey, now);
        } catch (DuplicateKeyException duplicate) {
            Allocation raced = replayAllocation(tenantId, sessionId, request, true);
            if (raced != null) {
                return raced;
            }
            throw duplicate;
        }
        return new Allocation(request.resourceId(), objectKey, request.byteLength(),
                request.digest());
    }

    public void upload(String tenantId, String sessionId, String resourceId, byte[] bytes) {
        config();
        Map<String, Object> row = findAllocation(tenantId, sessionId, resourceId, false);
        if (!"ALLOCATED".equals(row.get("state"))) {
            throw JournalStoreRows.conflict("managed_session_resource_conflict",
                    "The resource allocation is no longer uploadable.");
        }
        if (bytes.length != ((Number) row.get("byte_length")).longValue()) {
            throw JournalStoreRows.invalid("Uploaded bytes do not match the allocated length.");
        }
        store().putIfAbsent(text(row.get("object_key")), bytes);
    }

    public void finalize(String tenantId, String sessionId, String resourceId) {
        config();
        long now = System.currentTimeMillis();
        Map<String, Object> row = findAllocation(tenantId, sessionId, resourceId, false);
        if ("PUBLISHED".equals(row.get("state")) || "REFERENCED".equals(row.get("state"))) {
            return;
        }
        if (!"ALLOCATED".equals(row.get("state"))) {
            throw JournalStoreRows.conflict("managed_session_resource_conflict",
                    "The resource allocation is no longer finalizable.");
        }
        // Perform the OSS read and digest check outside any DB transaction or row lock.
        String objectKey = text(row.get("object_key"));
        byte[] bytes;
        try (InputStream stream = store().open(objectKey, () -> {})) {
            bytes = stream.readAllBytes();
        } catch (IOException error) {
            throw new IllegalStateException("Session resource read failed", error);
        }
        if (bytes.length != ((Number) row.get("byte_length")).longValue()
                || !JournalStoreRows.sha256(bytes).equals(row.get("sha256"))) {
            // Persist the quarantine in a separate REQUIRES_NEW transaction so it survives the
            // fail-closed throw below (and the rollback of any surrounding transaction).
            quarantineTx.executeWithoutResult(status -> jdbc.update(
                    "UPDATE ma_resource SET quarantine_reason = 'digest_mismatch',"
                            + " last_verified_at = ? WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                    now, tenantId, sessionId, resourceId));
            throw JournalStoreRows.conflict("managed_session_resource_conflict",
                    "The uploaded object does not match its allocated digest or length.");
        }
        finalizeTx.executeWithoutResult(status -> {
            int updated = jdbc.update("UPDATE ma_resource SET state = 'PUBLISHED', last_verified_at = ?"
                            + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?"
                            + " AND storage_kind = 'OSS_OBJECT' AND state = 'ALLOCATED'",
                    System.currentTimeMillis(),
                    tenantId, sessionId, resourceId);
            if (updated == 0) {
                Map<String, Object> current = findAllocation(tenantId, sessionId, resourceId, true);
                if (!"PUBLISHED".equals(current.get("state"))
                        && !"REFERENCED".equals(current.get("state"))) {
                    throw JournalStoreRows.conflict("managed_session_resource_conflict",
                            "The resource allocation is no longer finalizable.");
                }
            }
        });
    }

    private static String text(Object value) {
        return value instanceof byte[] bytes ? new String(bytes, StandardCharsets.UTF_8)
                : (String) value;
    }

    private Allocation replayAllocation(String tenantId, String sessionId, AllocateRequest request,
            boolean lock) {
        List<Map<String, Object>> existing = jdbc.queryForList(
                "SELECT storage_kind, state, object_key, byte_length, sha256 FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?"
                        + (lock ? JdbcLockClauses.share(jdbc) : ""),
                tenantId, sessionId, request.resourceId());
        if (existing.isEmpty()) {
            return null;
        }
        Map<String, Object> row = existing.getFirst();
        if ("OSS_OBJECT".equals(row.get("storage_kind"))
                && ((Number) row.get("byte_length")).longValue() == request.byteLength()
                && request.digest().equals(row.get("sha256"))) {
            return new Allocation(request.resourceId(), text(row.get("object_key")),
                    request.byteLength(), request.digest());
        }
        throw JournalStoreRows.conflict("managed_session_resource_conflict",
                "A resourceId was reused with different content metadata.");
    }

    private Map<String, Object> findAllocation(String tenantId, String sessionId,
            String resourceId, boolean lock) {
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT state, object_key, byte_length, sha256 FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND storage_kind ="
                        + " 'OSS_OBJECT'" + (lock ? JdbcLockClauses.share(jdbc) : ""),
                tenantId, sessionId, resourceId);
        if (rows.isEmpty()) {
            throw new ManagedAgentException(404, ManagedSessionStoreModels.ERROR_RESOURCE_NOT_FOUND,
                    "The Managed Session resource allocation does not exist.");
        }
        return rows.getFirst();
    }
}
