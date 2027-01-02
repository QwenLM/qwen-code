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
                if (!digest.equals(prior.requestDigest())
                        && (legacyRootDigest == null || !legacyRootDigest.equals(prior.requestDigest()))) {
                    throw conflict("idempotency_conflict");
                }
                return decode(prior.resultJson(), Receipt.class);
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
