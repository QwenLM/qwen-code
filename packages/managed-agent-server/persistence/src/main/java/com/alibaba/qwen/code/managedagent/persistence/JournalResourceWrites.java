package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.PublishToolResultRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowCallbackHandler;

import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

final class JournalResourceWrites {
    private final JournalFencing fencing;
    private final JournalStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final ManagedAgentSettings settings;

    JournalResourceWrites(JournalFencing fencing,
            JournalStoreRows storeRows,
            JdbcTemplate jdbc,
            ManagedAgentSettings settings) {
        this.fencing = fencing;
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.settings = settings;
    }

    private boolean ossEnabled() {
        var resources = settings == null ? null : settings.getSessionResources();
        return resources != null && resources.isEnabled();
    }

    ToolResultResourceRef publishAgentInstructions(String tenantId,
            String workspaceId, String sessionId, String instructions) {
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        byte[] bytes = instructions.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > ManagedSessionStoreModels.MAX_AGENT_INSTRUCTIONS_BYTES) {
            throw JournalStoreRows.payloadTooLarge("Agent instructions exceed 64 KiB.");
        }
        return publishAgentResource(tenantId, workspaceId, sessionId,
                "managed-agent-instructions", "agent-instructions-", bytes);
    }

    ToolResultResourceRef publishSessionInstructions(String tenantId,
            String workspaceId, String sessionId, String kind, String text) {
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        String prefix = switch (kind) {
            case InstructionTexts.WORKSPACE_KIND -> "workspace-instructions-";
            case InstructionTexts.USER_KIND -> "user-instructions-";
            case InstructionTexts.HOST_KIND -> "host-instructions-";
            case WorkspaceRules.KIND -> "workspace-rules-";
            default -> throw JournalStoreRows.invalid("Unknown instruction resource kind.");
        };
        if ((WorkspaceRules.KIND.equals(kind) ? text : InstructionTexts.requireText(text)).isEmpty()) {
            throw JournalStoreRows.invalid("An empty instruction layer publishes no resource.");
        }
        return publishAgentResource(tenantId, workspaceId, sessionId, kind, prefix,
                text.getBytes(StandardCharsets.UTF_8));
    }

    ToolResultResourceRef publishAgentSkills(String tenantId,
            String workspaceId, String sessionId, List<Map<String, Object>> skills) {
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        return publishAgentResource(tenantId, workspaceId, sessionId,
                "managed-agent-skills", "agent-skills-", AgentDefinitionExtensions.skillsBytes(skills));
    }

    ToolResultResourceRef publishInheritedExtensionResource(String tenantId, String workspaceId, String sessionId, StoredResource source) {
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        if (ManagedNativeJournalSnapshots.isSnapshotId(source.resourceId())) {
            throw JournalStoreRows.invalid("Native snapshot resources require fenced snapshot publication.");
        }
        if (!ManagedSessionStoreModels.INHERITED_EXTENSION_KINDS.contains(source.kind())
                || source.schemaVersion() != 1 || source.byteLength() > ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES
                || source.bytes().length != source.byteLength() || !JournalStoreRows.sha256(source.bytes()).equals(source.digest())) {
            throw JournalStoreRows.invalid("Invalid inherited extension resource");
        }
        return publishAgentResource(tenantId, workspaceId, sessionId, source.kind(), source.bytes(), source.resourceId());
    }

    ToolResultResourceRef publishAgentResource(String tenantId,
            String workspaceId, String sessionId, String kind, String prefix, byte[] bytes) {
        return publishAgentResource(tenantId, workspaceId, sessionId, kind, bytes, prefix + JournalStoreRows.sha256(bytes));
    }

    ToolResultResourceRef publishAgentResource(String tenantId, String workspaceId, String sessionId,
            String kind, byte[] bytes, String resourceId) {
        String digest = JournalStoreRows.sha256(bytes);
        Timestamp now = storeRows.databaseNow();
        JournalStoreRows.ResourceRow existing = storeRows.findResource(tenantId, sessionId, resourceId, LockMode.NONE);
        if (existing == null) {
            try {
                jdbc.update(
                        "INSERT INTO ma_resource (tenant_id,"
                            + " workspace_id, session_id, resource_id, kind, schema_version,"
                            + " byte_length, sha256, storage_kind, inline_bytes, publish_command_id,"
                            + " state, gmt_create, last_verified_at) VALUES (?, ?, ?, ?,"
                            + " ?, 1, ?, ?, 'MYSQL_INLINE', ?, ?, 'PUBLISHED', ?, ?)",
                        tenantId,
                        workspaceId,
                        sessionId,
                        resourceId,
                        kind,
                        bytes.length,
                        digest,
                        bytes,
                        resourceId,
                        now.getTime(),
                        now.getTime());
                return new ToolResultResourceRef(resourceId, kind, 1, bytes.length, digest);
            } catch (DuplicateKeyException duplicate) {
                existing = storeRows.findResource(tenantId, sessionId, resourceId, LockMode.SHARE);
                if (existing == null) {
                    throw duplicate;
                }
            }
        }
        JournalStoreRows.requireResourceScope(existing, tenantId, workspaceId, sessionId, resourceId);
        storeRows.verifyStoredResource(existing);
        if (!kind.equals(existing.kind())
                || existing.schemaVersion() != 1
                || existing.byteLength() != bytes.length
                || !digest.equals(existing.digest())) {
            throw JournalStoreRows.conflict("managed_session_resource_conflict",
                    "Agent configuration resource does not match.");
        }
        return new ToolResultResourceRef(resourceId, kind, 1, bytes.length, digest);
    }

    ToolResultResourceRef publishToolResult(String tenantId, String sessionId,
            String writerToken, PublishToolResultRequest request,
            RuntimeLifecycleAuthority authority) {
        return JournalFencing.normalizeDeadlock(
                "Tool result publication transaction was selected as a deadlock victim.",
                () -> doPublishToolResult(tenantId, sessionId, writerToken, request, authority));
    }

    private ToolResultResourceRef doPublishToolResult(String tenantId, String sessionId,
            String writerToken, PublishToolResultRequest request,
            RuntimeLifecycleAuthority authority) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        fencing.checkLifecycleWriter(tenantId, sessionId, authority);
        JournalStoreRows.validateStableId(request.writerId(), "writerId", 128);
        JournalStoreRows.validateCounter(request.writerGeneration(), "writerGeneration", 1);
        JournalStoreRows.validateStableId(request.resourceId(), "resourceId", 256);
        if (ManagedNativeJournalSnapshots.isSnapshotId(request.resourceId())) {
            throw JournalStoreRows.invalid("Native snapshot resources require fenced snapshot publication.");
        }
        JournalStoreRows.validateDigest(request.digest(), "resource digest", false);
        int limit = JournalStoreRows.toolResultLimit(request.kind());
        if (limit == 0 || request.schemaVersion() != 1 || request.byteLength() < 1) {
            throw JournalStoreRows.invalid("Tool result resource kind, version or length is invalid.");
        }
        if (request.byteLength() > limit || request.bytesBase64() != null
                && request.bytesBase64().length() > 4 * ((limit + 2) / 3)) {
            throw JournalStoreRows.payloadTooLarge("Tool result resource exceeds its byte limit.");
        }
        byte[] bytes = JournalStoreRows.decodeBase64(request.bytesBase64(), limit, "resource bytesBase64");
        if (bytes.length != request.byteLength() || !JournalStoreRows.sha256(bytes).equals(request.digest())) {
            throw JournalStoreRows.invalid("Tool result bytes do not match their length or digest.");
        }
        // Ordinary inline publication queues on its Session, like commit;
        // lifecycle authority retains its tenant guards.
        fencing.lockSessionFirst(tenantId, sessionId);
        fencing.requirePlacement(tenantId, request.workspaceId(), sessionId, writerToken, request.writerId(), false);
        if (authority == null) {
            fencing.requireSessionStorageOpenForRead(tenantId, request.workspaceId(), sessionId);
        } else {
            fencing.requireSessionStorageOpen(tenantId, request.workspaceId(), sessionId);
        }
        JournalStoreRows.HeadRow head = fencing.requireHeadAfterRootLock(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        // Unlike the other writer paths, a v2 claim fences this lane even
        // for the claiming lifecycle authority: tool results are never
        // published against a Session claimed under lifecycle protocol v2.
        fencing.requireNoLifecycleClaim(tenantId, sessionId);
        Timestamp now = storeRows.databaseNow();
        fencing.requireWriter(head, request.writerId(), request.writerGeneration(), writerToken, now, true);
        JournalStoreRows.ResourceRow existing = storeRows.findResource(tenantId, sessionId, request.resourceId(), LockMode.NONE);
        if (existing != null) {
            existing = storeRows.findResource(tenantId, sessionId, request.resourceId());
        }
        if (existing == null) {
            try {
                jdbc.update(
                        "INSERT INTO ma_resource (tenant_id,"
                            + " workspace_id, session_id, resource_id, kind, schema_version,"
                            + " byte_length, sha256, storage_kind, inline_bytes, publish_command_id,"
                            + " state, gmt_create, last_verified_at) VALUES (?, ?, ?, ?, ?, ?, ?,"
                            + " ?, 'MYSQL_INLINE', ?, ?, 'PUBLISHED', ?, ?)",
                        tenantId,
                        request.workspaceId(),
                        sessionId,
                        request.resourceId(),
                        request.kind(),
                        request.schemaVersion(),
                        request.byteLength(),
                        request.digest(),
                        bytes,
                        request.resourceId(),
                        now.getTime(),
                        now.getTime());
            } catch (DuplicateKeyException race) {
                existing = storeRows.findResource(tenantId, sessionId, request.resourceId(), LockMode.SHARE);
                if (existing == null) {
                    throw JournalStoreRows.conflict("managed_session_resource_conflict",
                            "A resourceId was reused with different content metadata.");
                }
            }
        }
        if (existing != null) {
            JournalStoreRows.requireResourceScope(existing, tenantId, request.workspaceId(), sessionId, request.resourceId());
            storeRows.verifyStoredResource(existing);
            if (!request.kind().equals(existing.kind()) || request.schemaVersion() != existing.schemaVersion()
                    || request.byteLength() != existing.byteLength() || !request.digest().equals(existing.digest())) {
                throw JournalStoreRows.conflict(
                        "managed_session_resource_conflict",
                        "A resourceId was reused with different content metadata.");
            }
        }
        return new ToolResultResourceRef(request.resourceId(), request.kind(), request.schemaVersion(),
                request.byteLength(), request.digest());
    }

    // Answers each resource's row as this transaction holds it: locked when
    // it already existed, or as inserted.
    Map<String, JournalStoreRows.ResourceRow> commitResources(String tenantId,
            String sessionId, CommitTransactionRequest request,
            long revision, Timestamp now,
            List<ValidatedResource> resources) {
        String ownerRef = ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, tenantId, sessionId);
        // Commits of different Sessions run concurrently, and a locking read
        // of a missing key would gap-lock the shared unique index so that two
        // Sessions inserting into one gap deadlock. Probe first, all ids in
        // one plain read; lock only a row that exists (a record lock), and let
        // the unique key decide a racing insert.
        Set<String> present = presentResourceIds(tenantId, sessionId, resources);
        Map<String, JournalStoreRows.ResourceRow> locked = lockPresent(tenantId, sessionId, resources, present);
        Map<String, JournalStoreRows.ResourceRow> held = new HashMap<>();
        for (ValidatedResource input : resources) {
            CommitResource resource = input.resource();
            if (held.containsKey(resource.resourceId())) {
                throw JournalStoreRows.invalid("resources contains a duplicate resourceId.");
            }
            JournalStoreRows.ResourceRow existing = null;
            if (present.contains(resource.resourceId()) || input.bytes() == null) {
                // A miss without bytes fails below and inserts nothing.
                existing = present.contains(resource.resourceId()) ? locked.get(resource.resourceId())
                        : storeRows.findResource(tenantId, sessionId, resource.resourceId());
            }
            if (existing == null) {
                if (input.bytes() == null) {
                    // An over-cap body can only land through the OSS allocation path;
                    // with that path disabled a missing external reference fails closed
                    // with 501 rather than the generic missing-resource 409. A captured
                    // publication resource already exists above and never reaches here.
                    if (resource.byteLength()
                            > ManagedSessionStoreModels.inlineResourceBytes(resource.kind())
                            && !ossEnabled()) {
                        throw new ManagedAgentException(
                                501, ManagedSessionStoreModels.ERROR_OSS_DISABLED,
                                "Resources larger than the inline limit require the disabled"
                                        + " OSS storage path.");
                    }
                    throw JournalStoreRows.conflict(
                            ManagedSessionStoreModels.ERROR_RESOURCE_MISSING,
                            "A referenced Managed Session resource is"
                                    + " missing.");
                }
                var inserted = new JournalStoreRows.ResourceRow(tenantId, request.workspaceId(), sessionId,
                        resource.resourceId(), resource.kind(), resource.schemaVersion(), resource.byteLength(),
                        resource.digest(), "MYSQL_INLINE", input.bytes(), null, null, null, "REFERENCED", null, null);
                existing = insertResource(inserted, request.commandId(), now);
                if (existing == null) {
                    held.put(resource.resourceId(), inserted);
                }
            }
            if (existing != null) {
                JournalStoreRows.requireResourceScope(existing, tenantId,
                        request.workspaceId(), sessionId,
                        resource.resourceId());
                storeRows.verifyStoredResource(existing);
                if (!resource.kind().equals(existing.kind())
                        || resource.schemaVersion()
                                != existing.schemaVersion()
                        || resource.byteLength() != existing.byteLength()
                        || !resource.digest().equals(existing.digest())) {
                    throw JournalStoreRows.conflict("managed_session_resource_conflict",
                            "A resourceId was reused with different"
                                    + " content metadata.");
                }
                if ("OSS_OBJECT".equals(existing.storageKind())
                        && "PUBLISHED".equals(existing.state())) {
                    int promoted = jdbc.update(
                            "UPDATE ma_resource SET state = 'REFERENCED', publish_command_id = ?,"
                                    + " last_verified_at = ? WHERE tenant_id = ? AND session_id = ?"
                                    + " AND resource_id = ? AND storage_kind = 'OSS_OBJECT'"
                                    + " AND state = 'PUBLISHED'",
                            request.commandId(), now.getTime(), tenantId, sessionId,
                            resource.resourceId());
                    if (promoted != 1) {
                        throw JournalStoreRows.conflict(
                                ManagedSessionStoreModels.ERROR_RESOURCE_MISSING,
                                "A referenced Managed Session resource is missing.");
                    }
                    existing = new JournalStoreRows.ResourceRow(existing.tenantId(),
                            existing.workspaceId(), existing.sessionId(), existing.resourceId(),
                            existing.kind(), existing.schemaVersion(), existing.byteLength(),
                            existing.digest(), existing.storageKind(), existing.bytes(),
                            existing.objectKey(), existing.objectVersionId(),
                            existing.encryptionKeyId(), "REFERENCED", existing.captureState(),
                            existing.deletionOperation());
                }
                held.put(resource.resourceId(), existing);
            }
        }
        if (!held.isEmpty()) {
            byte[] owner = ManagedSchemaKeys.identity(ownerRef);
            List<Object> arguments = new ArrayList<>();
            for (String resourceId : held.keySet()) {
                arguments.addAll(List.of(owner, revision, tenantId, request.workspaceId(), sessionId,
                        revision, resourceId, now.getTime()));
            }
            jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, tenant_id,"
                    + " workspace_id, session_id, journal_revision, resource_id, gmt_create) VALUES "
                    + String.join(", ", Collections.nCopies(held.size(), "('JOURNAL', ?, ?, ?, ?, ?, ?, ?, ?)")),
                    arguments.toArray());
        }
        return held;
    }

    private Set<String> presentResourceIds(String tenantId, String sessionId,
            List<ValidatedResource> resources) {
        if (resources.isEmpty()) {
            return Set.of();
        }
        List<Object> arguments = new ArrayList<>(List.of(tenantId, sessionId));
        resources.forEach(input -> arguments.add(input.resource().resourceId()));
        return new HashSet<>(jdbc.queryForList("SELECT resource_id FROM ma_resource WHERE tenant_id = ?"
                + " AND session_id = ? AND resource_id IN (" + AgentStoreRows.placeholders(resources.size()) + ")",
                String.class, arguments.toArray()));
    }

    // Locks the present rows in one read instead of one read per row; like those
    // reads, it names only keys the probe found.
    private Map<String, JournalStoreRows.ResourceRow> lockPresent(String tenantId, String sessionId,
            List<ValidatedResource> resources, Set<String> present) {
        Set<String> ids = new LinkedHashSet<>();
        resources.forEach(input -> {
            if (present.contains(input.resource().resourceId())) {
                ids.add(input.resource().resourceId());
            }
        });
        if (ids.isEmpty()) {
            return Map.of();
        }
        List<Object> arguments = new ArrayList<>(List.of(tenantId, sessionId));
        arguments.addAll(ids);
        Map<String, JournalStoreRows.ResourceRow> rows = new HashMap<>();
        jdbc.query("SELECT " + ManagedSchemaProjection.RESOURCE.columns() + " FROM ma_resource WHERE tenant_id = ?"
                        + " AND session_id = ? AND resource_id IN (" + AgentStoreRows.placeholders(ids.size()) + ")"
                        + JdbcLockClauses.clause(jdbc, LockMode.UPDATE),
                (RowCallbackHandler) result -> {
                    JournalStoreRows.ResourceRow row = JournalStoreRows.resourceRow(result);
                    rows.put(row.resourceId(), row);
                }, arguments.toArray());
        return rows;
    }

    // Inserts the row and answers null, or, when another writer committed the
    // same key first, the winner's row under a lock for the caller to verify
    // like any existing resource. The values come from the row the commit
    // keeps; the fields it leaves null are columns this insert leaves NULL.
    private JournalStoreRows.ResourceRow insertResource(JournalStoreRows.ResourceRow row,
            String commandId, Timestamp now) {
        try {
            jdbc.update("INSERT INTO ma_resource"
                            + " (tenant_id,"
                            + " workspace_id, session_id, resource_id,"
                            + " kind, schema_version, byte_length, sha256,"
                            + " storage_kind, inline_bytes,"
                            + " publish_command_id, state, gmt_create,"
                            + " last_verified_at) VALUES (?, ?, ?, ?,"
                            + " ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    row.tenantId(), row.workspaceId(), row.sessionId(),
                    row.resourceId(), row.kind(),
                    row.schemaVersion(), row.byteLength(),
                    row.digest(), row.storageKind(), row.bytes(), commandId,
                    row.state(), now.getTime(), now.getTime());
        } catch (DuplicateKeyException race) {
            JournalStoreRows.ResourceRow winner = storeRows.findResource(
                    row.tenantId(), row.sessionId(), row.resourceId(), LockMode.SHARE);
            if (winner == null) {
                throw JournalStoreRows.conflict("managed_session_resource_conflict",
                        "A resourceId was reused with different content metadata.");
            }
            return winner;
        }
        return null;
    }

    record ValidatedResource(CommitResource resource, byte[] bytes) {
    }
}
