package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionFile;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionSet;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

@Component
public final class ExternalWorkspaceMaterializationStore {
    private static final ReceiptNamespace NAMESPACE = ReceiptNamespace.EXTERNAL_WORKSPACE;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final ObjectMapper json = new ObjectMapper();

    public ExternalWorkspaceMaterializationStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.transaction.setTimeout(10);
    }

    public record Receipt(String materializationId, String workspaceId, String storageId,
            long workspaceGeneration, String displayName, String ownerActorId, String state, long materializedAt) {
    }

    public Receipt materialize(String tenant, String registeredAliasId, String displayName,
            String ownerActorId, String idempotencyKey, List<InstructionTexts.InstructionFile> instructionFiles) {
        return materialize(tenant, registeredAliasId, displayName, ownerActorId, idempotencyKey, instructionFiles, null);
    }

    public Receipt materialize(String tenant, String registeredAliasId, String displayName,
            String ownerActorId, String idempotencyKey, List<InstructionTexts.InstructionFile> instructionFiles,
            List<WorkspaceRules.RuleFile> ruleFiles) {
        try {
            if (tenant == null || !tenant.matches("[A-Za-z0-9._:-]{1,128}")
                    || registeredAliasId == null || !registeredAliasId.matches("[A-Za-z0-9._-]{1,128}")
                    || displayName == null || displayName.isBlank() || displayName.length() > 128
                    || displayName.codePoints().anyMatch(Character::isISOControl)
                    || ownerActorId == null || ownerActorId.isBlank()
                    || idempotencyKey == null || !idempotencyKey.matches("[A-Za-z0-9._:-]{1,128}")) {
                throw new IllegalArgumentException();
            }
            // The grantee is the operator's actor, not an authenticated
            // request actor; it passes the same identity admission.
            ManagedWorkspaceRegistry.actorKey(tenant, ownerActorId);
        } catch (IllegalArgumentException error) {
            throw new RuntimeBrokerException(400, "invalid_external_workspace_materialization",
                    "Invalid external Workspace materialization.", false);
        }
        // The operator's copy of the repository's files: this storage is
        // unreadable from here, so the import happens now or never.
        List<InstructionFile> normalized = instructionFiles == null
                ? null : InstructionTexts.normalizeStrict(instructionFiles);
        String instructions = normalized == null
                ? null : InstructionTexts.assembleForDirectory(normalized, WorkspaceRelativePath.ROOT);
        String instructionsFiles = normalized == null
                ? null : InstructionTexts.toStorageJson(1L, new InstructionSet(normalized, false));
        boolean rootOnly = normalized != null
                && normalized.stream().noneMatch(file -> file.name().contains("/"));
        String rules = ruleFiles == null ? null : WorkspaceRules.encode(WorkspaceRules.normalize(ruleFiles));
        WorkspaceStorageKindGuard.requireFreshTransaction();
        List<String> request = new ArrayList<>(List.of(registeredAliasId, displayName, ownerActorId));
        if (normalized != null) {
            request.add(instructionsFiles == null ? instructions : instructionsFiles);
        }
        if (rules != null) {
            request.addAll(List.of("rules", rules));
        }
        String digest = ManagedSchemaKeys.key(request.toArray(String[]::new));
        // Pre-V11 receipts hashed rendered root instructions; accept that legacy
        // digest on replay only when the retried payload is still root-only.
        String legacyRootDigest = rootOnly && instructionsFiles != null && rules == null
                ? ManagedSchemaKeys.key(registeredAliasId, displayName, ownerActorId, instructions) : null;
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant, 10);
            var prior = ManagedReceipts.find(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT,
                    tenant, idempotencyKey, false);
            if (prior != null) {
                // A deterministic Worker alias must not replay an ACTIVE receipt after unbinding.
                if (!jdbc.queryForList("SELECT 1 FROM ma_storage WHERE tenant_id = ? AND storage_id = ?"
                        + " AND storage_kind = 'EXTERNAL' AND registration_state = 'RETIRED'",
                        tenant, registeredAliasId).isEmpty()) {
                    throw conflict("external_workspace_conflict");
                }
                Receipt priorReceipt = decode(prior.resultJson(), Receipt.class);
                boolean exact = digest.equals(prior.requestDigest())
                        || (legacyRootDigest != null && legacyRootDigest.equals(prior.requestDigest()));
                if (!idempotencyKey.matches("pw-workspace-[0-9a-f]{32}")) {
                    if (exact) {
                        return priorReceipt;
                    }
                    throw conflict("idempotency_conflict");
                }
                String oldName = priorReceipt.displayName();
                String nameAgnosticDigest = normalized == null
                        ? ManagedSchemaKeys.key(registeredAliasId, oldName, ownerActorId)
                        : ManagedSchemaKeys.key(registeredAliasId, oldName, ownerActorId,
                                instructionsFiles == null ? instructions : instructionsFiles);
                if (!exact && !nameAgnosticDigest.equals(prior.requestDigest())) {
                    throw conflict("idempotency_conflict");
                }
                var names = jdbc.queryForList("SELECT w.display_name FROM ma_workspace w WHERE w.tenant_id = ?"
                        + " AND w.workspace_id = ? AND w.state = 'ACTIVE' AND EXISTS ("
                        + "SELECT 1 FROM ma_workspace_access a WHERE a.tenant_id = w.tenant_id"
                        + " AND a.workspace_id = w.workspace_id AND a.actor_id = ? AND a.role = 'OWNER')",
                        String.class, tenant, registeredAliasId, ownerActorId);
                if (names.size() != 1) {
                    throw conflict("external_workspace_conflict");
                }
                return new Receipt(priorReceipt.materializationId(), priorReceipt.workspaceId(),
                        priorReceipt.storageId(), priorReceipt.workspaceGeneration(), names.getFirst(),
                        priorReceipt.ownerActorId(), priorReceipt.state(), priorReceipt.materializedAt());
            }
            String shareLock = JdbcLockClauses.share(jdbc);
            var registrations = jdbc.query("SELECT registration_json, physical_id, registration_revision, storage_kind"
                            + " FROM ma_storage WHERE tenant_id = ? AND storage_id = ?"
                            + " AND storage_kind IN ('EXTERNAL', 'EPHEMERAL')"
                            + " AND registration_state = 'REGISTERED'" + shareLock,
                    (row, index) -> ManagedSchemaRows.read(row),
                    tenant, registeredAliasId);
            if (registrations.size() != 1) {
                throw conflict("external_workspace_conflict");
            }
            var storageRow = registrations.getFirst();
            // The shared strict decoder is the one every other reader of this
            // column uses; a lenient scalar coercion here would commit an
            // ACTIVE Workspace that every later consumer permanently refuses.
            // A stored registration this build cannot read is a permanent
            // ownership refusal, not a malformed request: keep the 409 the
            // sibling shape checks answer instead of a mapper 400.
            final ExternalStorageRegistry.RegisteredExternalStorage registration;
            try {
                registration = ExternalStorageRegistry
                        .decodeRegistration((String) storageRow.get("registration_json"));
            } catch (RuntimeException unreadable) {
                throw conflict("external_workspace_conflict");
            }
            String physical = registration.ownerKey();
            long revision = registration.registrationRevision();
            if (idempotencyKey.matches("pw-workspace-[0-9a-f]{32}")) {
                var existing = jdbc.queryForList("SELECT w.workspace_generation, w.display_name, w.gmt_create"
                                + " FROM ma_workspace w WHERE w.tenant_id = ? AND w.workspace_id = ? AND w.storage_id = ?"
                                + " AND w.state = 'ACTIVE' AND w.workspace_kind = 'ROOT' AND w.is_default = FALSE"
                                + " AND EXISTS (SELECT 1 FROM ma_workspace_access a WHERE a.tenant_id = w.tenant_id"
                                + " AND a.workspace_id = w.workspace_id AND a.actor_id = ? AND a.role = 'OWNER')",
                        tenant, registeredAliasId, registeredAliasId, ownerActorId);
                if (!existing.isEmpty()) {
                    boolean baseStorageMatches = !(registration.ephemeral() && !tenant.equals(registration.ephemeralTenantId()))
                            && registeredAliasId.equals(registration.tenantWorkspaceId())
                            && (registration.privateOwnerActorId() == null || registration.privateOwnerActorId().equals(ownerActorId))
                            && physical.equals(storageRow.get("physical_id"))
                            && storageRow.get("registration_revision") instanceof Number rowRevision
                            && rowRevision.longValue() == revision
                            && registration.storageKind().equals(storageRow.get("storage_kind"));
                    if (!baseStorageMatches || existing.size() != 1) {
                        throw conflict("external_workspace_conflict");
                    }
                    var row = existing.getFirst();
                    long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
                    String receiptKey = ManagedSchemaKeys.receiptKey(NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey);
                    Receipt stored = new Receipt(receiptKey, registeredAliasId, registeredAliasId,
                            ((Number) row.get("workspace_generation")).longValue(),
                            displayName, ownerActorId, "ACTIVE",
                            ((Number) row.get("gmt_create")).longValue());
                    ManagedReceipts.insert(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey,
                            digest, "MATERIALIZE_EXTERNAL_WORKSPACE", null, null, null, "COMPLETED", null, null,
                            encode(stored), now);
                    return new Receipt(stored.materializationId(), stored.workspaceId(), stored.storageId(),
                            stored.workspaceGeneration(), (String) row.get("display_name"), stored.ownerActorId(),
                            stored.state(), stored.materializedAt());
                }
            }
            if (registration.ephemeral() && !tenant.equals(registration.ephemeralTenantId())
                    || !registeredAliasId.equals(registration.tenantWorkspaceId())
                    || (registration.privateOwnerActorId() != null
                            && !registration.privateOwnerActorId().equals(ownerActorId))
                    || !physical.equals(storageRow.get("physical_id"))
                    || !(storageRow.get("registration_revision") instanceof Number rowRevision
                            && rowRevision.longValue() == revision)
                    || !registration.storageKind().equals(storageRow.get("storage_kind"))
                    || jdbc.queryForList("SELECT physical_id FROM ma_storage_owner WHERE physical_id = ?"
                            + " AND tenant_id = ? AND storage_id = ? AND storage_kind = ?"
                            + " AND mount_revision = ? AND mount_root = ? AND mount_state = 'UNVERIFIED'"
                            + " AND holder_id IS NULL AND binding_id IS NULL AND runtime_generation IS NULL"
                            + " AND runtime_session_id IS NULL AND maintenance_id IS NULL AND maintenance_generation IS NULL"
                            + shareLock,
                            String.class, ManagedSchemaKeys.identity(physical), tenant,
                            registeredAliasId, registration.storageKind(), revision,
                            registration.mountRoot()).size() != 1
                    || !jdbc.queryForList("SELECT 1 FROM ma_workspace WHERE tenant_id = ?"
                            + " AND (workspace_id = ? OR storage_id = ?) LIMIT 1", tenant,
                            registeredAliasId, registeredAliasId).isEmpty()
                    || !jdbc.queryForList("SELECT 1 FROM ma_runtime_binding"
                            + " WHERE tenant_id = ? AND (storage_id = ? OR workspace_id = ?) LIMIT 1",
                            tenant, registeredAliasId, registeredAliasId).isEmpty()) {
                throw conflict("external_workspace_conflict");
            }
            long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
            String receiptKey = ManagedSchemaKeys.receiptKey(NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey);
            Receipt receipt = new Receipt(receiptKey, registeredAliasId, registeredAliasId, 1,
                    displayName, ownerActorId, "ACTIVE", now);
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, materialization_receipt_key, state, workspace_kind, is_default, gmt_create, gmt_modified,"
                    + " instructions_revision, instructions_source, instructions_text, instructions_files,"
                    + " rules_revision, rules_files)"
                    + " VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'ACTIVE', 'ROOT', FALSE, ?, ?, ?, ?, ?, ?, ?, ?)", tenant,
                    registeredAliasId, registeredAliasId, displayName, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF, receiptKey, now, now, instructions == null ? null : 1L,
                    instructions == null ? null : ManagedInstructionStore.SOURCE_IMPORTED, instructions,
                    instructionsFiles, rules == null ? null : 1L, rules);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, ?, ?, 'OWNER')", tenant, registeredAliasId, ownerActorId);
            ManagedReceipts.insert(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey,
                    digest, "MATERIALIZE_EXTERNAL_WORKSPACE", null, null, null, "COMPLETED", null, null,
                    encode(receipt), now);
            return receipt;
        });
    }

    public void manage(String tenant, String workspace, String actor, String operation, String name, String requestId) {
        byte[] actorKey = ManagedWorkspaceRegistry.actorKey(tenant, actor);
        boolean remove = "remove".equals(operation);
        if (remove ? name != null : !"rename".equals(operation) || name == null || name.isBlank()
                || name.length() > 128 || name.codePoints().anyMatch(Character::isISOControl)) {
            throw new IllegalArgumentException();
        }
        WorkspaceStorageKindGuard.requireFreshTransaction();
        String key = ManagedSchemaKeys.key(requestId);
        String digest = ManagedSchemaKeys.key(workspace, actor, operation, remove ? "" : name);
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant, 10);
            ToolPublicationRetentionStore.lockTenant(jdbc, tenant, 10);
            var rows = jdbc.query("SELECT w.state, s.registration_state, s.registration_json, s.registration_revision,"
                    + " s.physical_id FROM ma_workspace w JOIN ma_workspace_access a"
                    + " ON a.tenant_id = w.tenant_id AND a.workspace_id = w.workspace_id"
                    + " JOIN ma_storage s ON s.tenant_id = w.tenant_id AND s.storage_id = w.storage_id"
                    + " WHERE w.tenant_id = ? AND w.workspace_id = ? AND w.storage_id = ? AND w.workspace_kind = 'ROOT'"
                    + " AND w.is_default = FALSE AND a.role = 'OWNER' AND a.actor_id = ? AND s.storage_kind = 'EXTERNAL'"
                    + " AND s.fence_operation_id IS NULL FOR UPDATE",
                    (row, index) -> ManagedSchemaRows.read(row), tenant, workspace, workspace, actor);
            require(rows.size() == 1);
            var row = rows.getFirst();
            ExternalStorageRegistry.RegisteredExternalStorage registration;
            try {
                registration = ExternalStorageRegistry.decodeRegistration((String) row.get("registration_json"));
            } catch (RuntimeException unreadable) {
                throw conflict("external_workspace_conflict");
            }
            require(!registration.ephemeral() && actor.equals(registration.privateOwnerActorId())
                    && workspace.equals(registration.tenantWorkspaceId()) && registration.ownerKey().equals(row.get("physical_id"))
                    && row.get("registration_revision") instanceof Number revision
                    && revision.longValue() == registration.registrationRevision());
            var prior = ManagedReceipts.find(jdbc, NAMESPACE, tenant, ReceiptScope.ACTOR, actor, key, false);
            if (prior != null) {
                if (!digest.equals(prior.requestDigest())) {
                    throw conflict("idempotency_conflict");
                }
                return;
            }
            if (remove && "REMOVED".equals(row.get("state")) && "RETIRED".equals(row.get("registration_state"))) {
                return;
            }
            require("ACTIVE".equals(row.get("state")) && "REGISTERED".equals(row.get("registration_state")));
            long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
            if (remove) {
                retire(tenant, workspace, registration, now);
            } else {
                jdbc.update("UPDATE ma_workspace SET display_name = ?, gmt_modified = ? WHERE tenant_id = ? AND workspace_id = ?",
                        name, now, tenant, workspace);
            }
            ManagedReceipts.insert(jdbc, NAMESPACE, tenant, ReceiptScope.ACTOR, actor, key, digest,
                    remove ? "REMOVE_EXTERNAL_WORKSPACE" : "RENAME_EXTERNAL_WORKSPACE", actorKey, null, null,
                    "COMPLETED", null, null, "{}", now);
        });
    }

    private void retire(String tenant, String workspace, ExternalStorageRegistry.RegisteredExternalStorage registration,
            long now) {
        require(jdbc.queryForList("SELECT 1 FROM ma_workspace WHERE tenant_id = ? AND workspace_id <> ?"
                + " AND (parent_workspace_id = ? OR storage_id = ?) AND state <> 'REMOVED' LIMIT 1 FOR UPDATE",
                tenant, workspace, workspace, workspace).isEmpty());
        require(jdbc.queryForList("SELECT 1 FROM ma_runtime_binding WHERE tenant_id = ? AND (workspace_id = ? OR storage_id = ?)"
                + " AND binding_state <> 'RELEASED' LIMIT 1 FOR UPDATE", tenant, workspace, workspace).isEmpty());
        require(jdbc.queryForList("SELECT 1 FROM ma_runtime_slot WHERE tenant_id = ? AND (workspace_id = ? OR storage_id = ?)"
                + " AND active_binding_id IS NOT NULL LIMIT 1 FOR UPDATE", tenant, workspace, workspace).isEmpty());
        require(jdbc.queryForList("SELECT 1 FROM ma_runtime_session WHERE execution_storage_id = ? OR (tenant_id = ? AND workspace_id = ?"
                + " AND (session_state NOT IN ('RELEASED','FAILED') OR mount_operation_id IS NOT NULL)) LIMIT 1 FOR UPDATE",
                ManagedSchemaKeys.identity(registration.ownerKey()), tenant, workspace).isEmpty());
        require(jdbc.queryForList("SELECT 1 FROM ma_tool_execution e JOIN ma_runtime_binding b ON e.binding_id = b.binding_id"
                + " WHERE b.tenant_id = ? AND b.workspace_id = ? AND e.execution_state NOT IN ('SETTLED','ABANDONED')"
                + " LIMIT 1 FOR UPDATE", tenant, workspace).isEmpty());
        require(jdbc.queryForList("SELECT 1 FROM ma_schedule WHERE tenant_id = ? AND workspace_id = ?"
                + " AND state <> 'retired' LIMIT 1 FOR UPDATE", tenant, workspace).isEmpty());
        var sessionRows = jdbc.queryForList("SELECT session_id, status FROM ma_session WHERE tenant_id = ?"
                + " AND (workspace_id = ? OR workspace_storage_id = ?) ORDER BY session_id FOR UPDATE",
                tenant, workspace, workspace);
        require(sessionRows.stream().allMatch(row -> List.of("CLOSED", "ARCHIVED", "DELETED").contains(row.get("status"))));
        require(jdbc.queryForList("SELECT 1 FROM ma_session_head h LEFT JOIN ma_session s ON s.tenant_id = h.tenant_id"
                + " AND s.session_id = h.session_id AND s.workspace_id = h.workspace_id WHERE h.tenant_id = ?"
                + " AND h.workspace_id = ? AND (s.session_id IS NULL OR h.recovery_status <> 'READY') LIMIT 1 FOR UPDATE",
                tenant, workspace).isEmpty());
        for (var row : sessionRows) {
            String session = (String) row.get("session_id");
            try {
                JdbcWorkspaceLifecycleStore.requireIdleJournalForRetirement(jdbc, json, tenant, session);
            } catch (RuntimeException busy) {
                throw conflict("external_workspace_conflict");
            }
            require(jdbc.queryForList("SELECT record_id FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                    + " AND record_kind = 'ACTION' AND (state IS NULL OR state NOT IN ('decided','expired','cancelled'))"
                    + " LIMIT 1 FOR UPDATE", tenant, session).isEmpty());
        }
        require(jdbc.queryForList("SELECT 1 FROM ma_turn t JOIN ma_session s ON s.tenant_id = t.tenant_id AND s.session_id = t.session_id"
                + " WHERE s.tenant_id = ? AND s.workspace_id = ? AND " + WorkspaceCreationStore.LIVE_TURN
                + " LIMIT 1 FOR UPDATE", tenant, workspace).isEmpty());
        require(jdbc.queryForList("SELECT 1 FROM ma_operation WHERE tenant_id = ? AND (workspace_id = ? OR storage_id = ?"
                + " OR session_id IN (SELECT session_id FROM ma_session WHERE tenant_id = ? AND workspace_id = ?))"
                + " AND state NOT IN (" + WorkspaceCreationStore.TERMINAL_OPERATION_STATES + ")"
                + WorkspaceCreationStore.TERMINAL_OPERATION_KINDS
                + " LIMIT 1 FOR UPDATE", tenant, workspace, workspace, tenant, workspace).isEmpty());
        require(jdbc.update("DELETE FROM ma_storage_owner WHERE physical_id = ? AND tenant_id = ? AND storage_id = ?"
                + " AND storage_kind = 'EXTERNAL' AND mount_root = ? AND mount_revision = ? AND mount_state = 'UNVERIFIED'"
                + " AND member_count = 0 AND mount_operation_id IS NULL"
                + " AND holder_id IS NULL AND binding_id IS NULL AND runtime_generation IS NULL AND runtime_session_id IS NULL"
                + " AND maintenance_id IS NULL AND maintenance_generation IS NULL", ManagedSchemaKeys.identity(registration.ownerKey()),
                tenant, workspace, registration.mountRoot(), registration.registrationRevision()) == 1);
        require(jdbc.update("UPDATE ma_storage SET registration_state = 'RETIRED', alias_path_hash = NULL, gmt_modified = ?"
                + " WHERE tenant_id = ? AND storage_id = ?", now, tenant, workspace) == 1);
        require(jdbc.update("UPDATE ma_workspace SET state = 'REMOVED', gmt_modified = ? WHERE tenant_id = ? AND workspace_id = ?",
                now, tenant, workspace) == 1);
    }

    private static void require(boolean condition) {
        if (!condition) {
            throw conflict("external_workspace_conflict");
        }
    }

    public Optional<Receipt> findByPhysicalKey(String tenant, String providerId, String physicalKey) {
        String owner = new ExternalStorageIdentity(providerId, physicalKey, 1).ownerKey();
        List<String> records = jdbc.queryForList("SELECT r.result_json FROM ma_workspace w"
                + " JOIN ma_request_receipt r ON r.receipt_key = w.materialization_receipt_key"
                + " AND r.tenant_id = w.tenant_id AND r.namespace = ? AND r.scope_kind = ?"
                + " JOIN ma_storage s ON s.tenant_id = w.tenant_id"
                + " AND s.storage_id = w.storage_id AND s.physical_id = ?"
                + " AND s.registration_state = 'REGISTERED'"
                + " JOIN ma_storage_owner o ON o.tenant_id = s.tenant_id"
                + " AND o.physical_id = s.physical_id AND o.storage_kind = s.storage_kind"
                + " WHERE w.tenant_id = ? AND w.state = 'ACTIVE' AND w.workspace_kind = 'ROOT'",
                String.class, NAMESPACE.name(), ReceiptScope.TENANT.name(), ManagedSchemaKeys.identity(owner), tenant);
        if (records.isEmpty()) {
            return Optional.empty();
        }
        if (records.size() != 1) {
            throw new RuntimeBrokerException(409, "external_workspace_conflict",
                    "External Workspace storage ownership is ambiguous.", false);
        }
        Receipt receipt = decode(records.getFirst(), Receipt.class);
        if (!receipt.storageId().equals(receipt.workspaceId())) {
            throw new RuntimeBrokerException(409, "external_workspace_conflict",
                    "External Workspace receipt does not match its registered alias.", false);
        }
        return Optional.of(receipt);
    }

    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw WorkspaceExecutionStore
                    .unavailable();
        }
    }

    private <T> T decode(String value, Class<T> type) {
        try {
            return json.readValue(value, type);
        } catch (JsonProcessingException | IllegalArgumentException error) {
            throw conflict("external_workspace_conflict");
        }
    }

    private static RuntimeBrokerException conflict(String code) {
        return new RuntimeBrokerException(409, code, "External Workspace materialization conflicts with existing ownership.", false);
    }
}
