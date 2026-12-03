package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeStorage;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

@Repository
public class JdbcSshWorkspaceStore
        implements SshWorkspaceStore {
    private static final ObjectMapper JSON = new ObjectMapper();

    /**
     * D7-2: how long a registration that may have reached its node parks
     * before its node is read again. A register-storage still running on the
     * node when its caller gave up finishes well within it.
     */
    static final long PARK_DELAY_MILLIS = 300_000;

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;

    public JdbcSshWorkspaceStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
    }

    /**
     * D7-2: a registration parked recovery_blocked. Only a reserved one can
     * have reached its node; its registration names the identity and the
     * marker the node would hold.
     */

    public Operation begin(String tenant, String actor, String key,
            String node, String path, String name) {
        validateRequest(key, node, path, name);
        String id = "wop_" + ManagedSchemaKeys.key(tenant, actor, key);
        String digest = ManagedSchemaKeys.key(node, path, name);
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant);
            var rows = operationRows(tenant, actor, id, true);
            if (!rows.isEmpty()) {
                if (!digest.equals(rows.getFirst().get("request_digest"))) {
                    throw new ManagedAgentException(409, "idempotency_conflict", "Registration key was used for another request.");
                }
                return operation(rows.getFirst(), true);
            }
            String workspace = "ws_" + UUID.randomUUID();
            String storage = "ssh_" + UUID.randomUUID();
            Map<String, Object> request = Map.of("actorId", actor, "nodeId", node, "path", path,
                    "displayName", name, "workspaceId", workspace, "storageId", storage,
                    "registrationId", UUID.randomUUID().toString());
            jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id, tenant_id,"
                            + " target_kind, target_id, actor_id, idempotency_key, idempotency_digest,"
                            + " request_digest, request_json, state, phase, gmt_create, gmt_modified)"
                            + " VALUES (?, 'TENANT', ?, ?, ?, ?, 'WORKSPACE', ?, ?, ?, ?, ?, ?, 'PENDING', 'PENDING', "
                            + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                    bytes(operationKey(tenant, id)), bytes(tenant), OPERATION, id, tenant,
                    bytes(workspace), actor, bytes(key), ManagedSchemaKeys.key(key), digest, encode(request));
            return new Operation(id, "workspace_create", "pending", null, null, false);
        });
    }

    public Operation get(String tenant, String actor, String id) {
        var rows = operationRows(tenant, actor, id, false);
        if (rows.isEmpty()) {
            throw new ManagedAgentException(404, "operation_not_found", "Workspace registration not found.");
        }
        return operation(rows.getFirst(), true);
    }

    public Operation replay(String tenant, String actor, String key,
            String node, String path, String name) {
        validateRequest(key, node, path, name);
        var rows = operationRows(tenant, actor, "wop_" + ManagedSchemaKeys.key(tenant, actor, key), false);
        if (rows.isEmpty()) {
            return null;
        }
        if (!ManagedSchemaKeys.key(node, path, name).equals(rows.getFirst().get("request_digest"))) {
            throw new ManagedAgentException(409, "idempotency_conflict", "Registration key was used for another request.");
        }
        return operation(rows.getFirst(), true);
    }

    private static void validateRequest(String key, String node, String path, String name) {
        if (key == null || key.isBlank() || key.length() > 512
                || node == null || node.isBlank() || node.length() > 128
                || path == null || path.isBlank() || path.length() > 512
                || name == null || name.isBlank() || name.length() > 512) {
            throw new ManagedAgentException(400, "invalid_request", "Workspace registration request is invalid.");
        }
    }

    public Intent claim(String tenant, String actor, String id, String owner) {
        return transaction.execute(status -> {
            var rows = operationRows(tenant, actor, id, true);
            if (rows.isEmpty() || !List.of("PENDING", "RUNNING").contains(rows.getFirst().get("state"))) {
                return null;
            }
            int updated = jdbc.update("UPDATE ma_operation SET state = 'RUNNING', phase = 'RUNNING', claim_owner = ?,"
                            + " claim_generation = claim_generation + 1, claim_until = " + ManagedSchemaTime.SQL_NOW + " + 120000,"
                            + " gmt_modified = " + ManagedSchemaTime.SQL_NOW
                            + " WHERE operation_ref = ? AND (claim_until IS NULL OR claim_until < " + ManagedSchemaTime.SQL_NOW + ")",
                    owner, bytes(operationKey(tenant, id)));
            if (updated != 1) {
                return null;
            }
            return intent(id, tenant, rows.getFirst());
        });
    }

    private static Intent intent(String id, String tenant, Map<String, Object> row) {
        Map<String, Object> value = decode((String) row.get("request_json"));
        Map<String, Object> registration = decode((String) row.get("result_json"));
        return new Intent(id, tenant, SshWorkspaceStore.string(value, "actorId"), SshWorkspaceStore.string(value, "nodeId"), SshWorkspaceStore.string(value, "path"),
                SshWorkspaceStore.string(value, "displayName"), SshWorkspaceStore.string(value, "workspaceId"), SshWorkspaceStore.string(value, "storageId"),
                SshWorkspaceStore.string(value, "registrationId"), registration);
    }

    public void reserve(Intent intent, String owner, Map<String, Object> registration) {
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, intent.tenantId());
            requireClaim(intent, owner);
            Map<String, Object> identity = SshWorkspaceStore.object(registration, "identity");
            LocalStorageOwners.requireNonOverlapping(jdbc, physicalIdentity(identity));
            String physical = physicalKey(identity);
            String root = SshWorkspaceStore.string(identity, "root");
            jdbc.update("INSERT INTO ma_storage_owner (physical_id, storage_kind, tenant_id, storage_id,"
                            + " mount_root, mount_host_id, mount_device, mount_inode, mount_birth_time, mount_registration_id)"
                            + " VALUES (?, 'SSH_LOCAL', ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE physical_id = physical_id",
                    bytes(physical), intent.tenantId(), intent.storageId(), root, SshWorkspaceStore.string(identity, "hostId"),
                    SshWorkspaceStore.string(identity, "device"), SshWorkspaceStore.string(identity, "inode"), SshWorkspaceStore.string(identity, "birthTime"), intent.registrationId());
            var rows = jdbc.queryForList("SELECT storage_kind, mount_registration_id FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE", bytes(physical));
            if (rows.size() != 1 || !KIND.equals(rows.getFirst().get("storage_kind"))
                    || !intent.registrationId().equals(rows.getFirst().get("mount_registration_id"))) {
                throw new ManagedAgentException(409, "storage_already_registered", "Physical directory already has an owner.");
            }
            jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id,"
                            + " storage_kind, registration_state, registration_revision, registration_json)"
                            + " VALUES (?, ?, ?, 'SSH_LOCAL', 'FENCE_ONLY', 1, ?)"
                            + " ON DUPLICATE KEY UPDATE tenant_id = tenant_id",
                    intent.tenantId(), intent.storageId(), bytes(physical), encode(registration));
            jdbc.update("UPDATE ma_operation SET result_json = ? WHERE operation_ref = ?", encode(registration),
                    bytes(operationKey(intent.tenantId(), intent.operationId())));
        });
    }

    public void complete(Intent intent, String owner) {
        transaction.executeWithoutResult(status -> {
            requireClaim(intent, owner);
            publish(intent);
            if (finish(intent, owner, "COMPLETED", null) != 1) {
                throw new ManagedAgentException(409, "operation_claim_lost", "Registration claim expired.");
            }
        });
    }

    /** Turns the reserved storage into the registered Workspace. */
    private void publish(Intent intent) {
        var rows = jdbc.queryForList("SELECT physical_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?"
                + " AND storage_kind = 'SSH_LOCAL' FOR UPDATE", intent.tenantId(), intent.storageId());
        if (rows.size() != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
        jdbc.update("UPDATE ma_storage SET registration_state = 'REGISTERED', mount_revision = 1"
                + " WHERE tenant_id = ? AND storage_id = ?", intent.tenantId(), intent.storageId());
        if (jdbc.update("UPDATE ma_storage_owner SET mount_state = 'READY', mount_revision = 1,"
                        + " mount_completed_operation_id = ?, mount_operation_id = NULL WHERE physical_id = ?"
                        + " AND mount_registration_id = ? AND storage_kind = 'SSH_LOCAL'",
                intent.registrationId(), bytes(text(rows.getFirst().get("physical_id"))), intent.registrationId()) != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE')", intent.tenantId(), intent.workspaceId(), intent.storageId(),
                intent.displayName(), WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, ?, ?, 'OWNER')",
                intent.tenantId(), intent.workspaceId(), intent.actorId());
    }

    /**
     * D7-2: a retryable failure returns to pending. Otherwise only a
     * reservation can have reached the node, since register-storage runs
     * after it: an unreserved registration never left Java, so its refusal
     * is final, while a reserved one parks recovery_blocked until its node
     * proves whether the marker landed.
     */
    public void fail(Intent intent, String owner, String code, boolean retryable) {
        transaction.executeWithoutResult(status -> {
            if (retryable) {
                finish(intent, owner, "PENDING", code);
                return;
            }
            String key = operationKey(intent.tenantId(), intent.operationId());
            jdbc.update("UPDATE ma_operation SET"
                            + " state = CASE WHEN result_json IS NOT NULL THEN 'RECOVERY_BLOCKED' ELSE 'FAILED' END,"
                            + " phase = CASE WHEN result_json IS NOT NULL THEN 'RECOVERY_BLOCKED' ELSE 'FAILED' END,"
                            + " admission_stage = CASE WHEN result_json IS NOT NULL THEN 'JAVA_DURABLE' ELSE admission_stage END,"
                            + " delivery_state = CASE WHEN result_json IS NOT NULL THEN 'BLOCKED' ELSE delivery_state END,"
                            + " failure_code = ?,"
                            + " available_at = CASE WHEN result_json IS NOT NULL THEN " + ManagedSchemaTime.SQL_NOW + " + ? ELSE available_at END,"
                            + " completed_at = CASE WHEN result_json IS NULL THEN " + ManagedSchemaTime.SQL_NOW + " ELSE completed_at END,"
                            + " claim_owner = NULL, claim_until = NULL,"
                            + " gmt_modified = " + ManagedSchemaTime.SQL_NOW
                            + " WHERE operation_ref = ? AND claim_owner = ? AND state = 'RUNNING'"
                            + " AND claim_until > " + ManagedSchemaTime.SQL_NOW,
                    code, PARK_DELAY_MILLIS, bytes(key), owner);
        });
    }

    /** D7-2: parked registrations due for their node to be read again. */
    public List<StoreModels.ParkedOperation> findParked(int limit) {
        return WorkspaceOperations.rows(jdbc, "SELECT tenant_id, operation_id FROM ma_operation WHERE operation_kind ="
                        + " 'WORKSPACE_CREATE' AND state = 'RECOVERY_BLOCKED' AND available_at <= "
                        + ManagedSchemaTime.SQL_NOW + " ORDER BY available_at LIMIT ?", limit).stream()
                .map(row -> new StoreModels.ParkedOperation(text(row.get("tenant_id")), null,
                        text(row.get("operation_id")), OPERATION))
                .toList();
    }

    /** A parked registration, or empty once it left the parked state. */
    public Optional<Parked> parked(String tenant, String operationId) {
        return parkedRow(tenant, operationId, false);
    }

    /**
     * D7-2: its node holds the marker, so the registration landed: finish it
     * as the original attempt would have, while it is still parked.
     */
    public boolean completeParked(String tenant, String operationId) {
        return Boolean.TRUE.equals(transaction.execute(status -> {
            Parked parked = parkedRow(tenant, operationId, true).orElse(null);
            if (parked == null || !parked.reserved()) {
                return false;
            }
            publish(parked.intent());
            return settleParked(tenant, operationId, "COMPLETED", null) == 1;
        }));
    }

    /**
     * D7-2: the registration can no longer land. Fail it and release what it
     * reserved, the storage alias and the physical directory's owner, only
     * while both are still this registration's unfinished reservation.
     */
    public boolean releaseParked(String tenant, String operationId, String code) {
        return Boolean.TRUE.equals(transaction.execute(status -> {
            Parked parked = parkedRow(tenant, operationId, true).orElse(null);
            if (parked == null) {
                return false;
            }
            Intent intent = parked.intent();
            if (parked.reserved()) {
                jdbc.update("DELETE FROM ma_storage WHERE tenant_id = ? AND storage_id = ? AND storage_kind = 'SSH_LOCAL'"
                                + " AND registration_state = 'FENCE_ONLY'",
                        tenant, intent.storageId());
                jdbc.update("DELETE FROM ma_storage_owner WHERE physical_id = ? AND storage_kind = 'SSH_LOCAL'"
                                + " AND mount_registration_id = ? AND mount_state = 'UNVERIFIED'",
                        bytes(physicalKey(SshWorkspaceStore.object(intent.registration(), "identity"))), intent.registrationId());
            }
            return settleParked(tenant, operationId, "FAILED", code) == 1;
        }));
    }

    /** D7-2: nothing is proven yet; read the node again after the delay. */
    public boolean reparkParked(String tenant, String operationId, long delayMillis) {
        return jdbc.update("UPDATE ma_operation SET available_at = " + ManagedSchemaTime.SQL_NOW + " + ?,"
                        + " attempt_count = attempt_count + 1, gmt_modified = " + ManagedSchemaTime.SQL_NOW
                        + " WHERE operation_ref = ? AND state = 'RECOVERY_BLOCKED'",
                Math.max(0, delayMillis), bytes(operationKey(tenant, operationId))) == 1;
    }

    private Optional<Parked> parkedRow(String tenant, String operationId, boolean lock) {
        var rows = WorkspaceOperations.rows(jdbc, "SELECT * FROM ma_operation WHERE operation_ref = ?"
                        + " AND operation_kind = 'WORKSPACE_CREATE' AND tenant_id = ? AND state = 'RECOVERY_BLOCKED'"
                        + (lock ? " FOR UPDATE" : ""),
                bytes(operationKey(tenant, operationId)), tenant);
        return rows.isEmpty() ? Optional.empty()
                : Optional.of(new Parked(intent(operationId, tenant, rows.getFirst()),
                        (String) rows.getFirst().get("failure_code")));
    }

    private int settleParked(String tenant, String operationId, String state, String code) {
        return jdbc.update("UPDATE ma_operation SET state = ?, phase = ?, failure_code = ?,"
                        + " delivery_state = CASE WHEN ? = 'COMPLETED' THEN 'CONFIRMED' ELSE 'BLOCKED' END,"
                        + " gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", completed_at = " + ManagedSchemaTime.SQL_NOW
                        + " WHERE operation_ref = ? AND state = 'RECOVERY_BLOCKED'",
                state, state, code, state, bytes(operationKey(tenant, operationId)));
    }

    public SshRuntimeStorage runtimeStorage(RuntimeScope scope) {
        var rows = jdbc.queryForList("SELECT storage_id, workspace_generation FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?",
                scope.getTenantId(), scope.getWorkspaceId());
        if (rows.isEmpty()) {
            return null;
        }
        var storage = runtimeStorage(scope.getTenantId(), text(rows.getFirst().get("storage_id")));
        if (storage != null && !scope.getWorkspaceGeneration().equals(rows.getFirst().get("workspace_generation").toString())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return storage;
    }

    public SshRuntimeStorage runtimeStorage(String tenant, String storage) {
        var rows = jdbc.queryForList("SELECT storage_kind, registration_state, registration_json FROM ma_storage"
                + " WHERE tenant_id = ? AND storage_id = ?", tenant, storage);
        if (rows.isEmpty() || !KIND.equals(rows.getFirst().get("storage_kind"))) {
            return null;
        }
        if (!"REGISTERED".equals(rows.getFirst().get("registration_state"))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Map<String, Object> registration = decode((String) rows.getFirst().get("registration_json"));
        return new SshRuntimeStorage(SshWorkspaceStore.string(registration, "nodeId"), storage,
                SshWorkspaceStore.string(SshWorkspaceStore.object(registration, "identity"), "root"), registration);
    }

    public boolean verify(ContextBinding binding) {
        SshRuntimeStorage storage = runtimeStorage(binding.getTenantId(), binding.getStorageId());
        if (storage == null) {
            return false;
        }
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE tenant_id = ? AND storage_id = ? AND fence_operation_id IS NULL",
                Long.class, binding.getTenantId(), binding.getStorageId()) != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Map<String, Object> identity = SshWorkspaceStore.object(storage.registration(), "identity");
        var rows = jdbc.queryForList("SELECT mount_state, mount_registration_id FROM ma_storage_owner WHERE physical_id = ? AND storage_kind = 'SSH_LOCAL'",
                bytes(physicalKey(identity)));
        if (rows.size() != 1 || !"READY".equals(rows.getFirst().get("mount_state"))
                || !SshWorkspaceStore.string(SshWorkspaceStore.object(storage.registration(), "marker"), "registrationId").equals(rows.getFirst().get("mount_registration_id"))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return true;
    }

    private void requireClaim(Intent intent, String owner) {
        if (jdbc.queryForList("SELECT operation_ref FROM ma_operation WHERE operation_ref = ? AND claim_owner = ?"
                + " AND state = 'RUNNING' AND claim_until > " + ManagedSchemaTime.SQL_NOW + " FOR UPDATE", String.class,
                bytes(operationKey(intent.tenantId(), intent.operationId())), owner).size() != 1) {
            throw new ManagedAgentException(409, "operation_claim_lost", "Registration claim expired.");
        }
    }

    private int finish(Intent intent, String owner, String state, String code) {
        return jdbc.update("UPDATE ma_operation SET state = ?, phase = ?, failure_code = ?, claim_owner = NULL, claim_until = NULL,"
                        + " gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", completed_at = CASE WHEN ? IN ('COMPLETED', 'FAILED') THEN "
                        + ManagedSchemaTime.SQL_NOW + " ELSE NULL END WHERE operation_ref = ? AND claim_owner = ? AND state = 'RUNNING'"
                        + " AND claim_until > " + ManagedSchemaTime.SQL_NOW,
                state, state, code, state,
                bytes(operationKey(intent.tenantId(), intent.operationId())), owner);
    }

    private List<Map<String, Object>> operationRows(String tenant, String actor, String id, boolean lock) {
        return WorkspaceOperations.rows(jdbc, "SELECT * FROM ma_operation WHERE operation_ref = ? AND operation_kind = 'WORKSPACE_CREATE'"
                        + " AND tenant_id = ? AND actor_id = ?" + (lock ? " FOR UPDATE" : ""),
                bytes(operationKey(tenant, id)), tenant, actor);
    }

    private static Operation operation(Map<String, Object> row, boolean replayed) {
        var request = decode((String) row.get("request_json"));
        String state = (String) row.get("state");
        return new Operation((String) row.get("operation_id"), "workspace_create", state.toLowerCase(Locale.ROOT),
                "COMPLETED".equals(state) ? SshWorkspaceStore.string(request, "workspaceId") : null, (String) row.get("failure_code"), replayed);
    }

    public static String physicalKey(Map<String, Object> identity) {
        return LocalStorageOwners.physicalKey(physicalIdentity(identity));
    }

    private static StorageIdentityReader.Identity physicalIdentity(Map<String, Object> identity) {
        return new StorageIdentityReader.Identity(SshWorkspaceStore.string(identity, "root"), SshWorkspaceStore.string(identity, "hostId"),
                SshWorkspaceStore.string(identity, "device"), SshWorkspaceStore.string(identity, "inode"), SshWorkspaceStore.string(identity, "birthTime"));
    }

    static String physicalKey(JdbcTemplate jdbc, String tenant, String storage) {
        return physicalKey(jdbc, tenant, storage,
                TransactionSynchronizationManager.isActualTransactionActive() ? LockMode.UPDATE : LockMode.NONE);
    }

    static String physicalKey(JdbcTemplate jdbc, String tenant, String storage, LockMode mode) {
        String lock = JdbcLockClauses.clause(jdbc, mode);
        var rows = jdbc.queryForList("SELECT tenant_id, storage_id, storage_kind, registration_state, physical_id, fence_operation_id"
                + " FROM ma_storage WHERE tenant_id = ? AND storage_id = ?" + lock,
                tenant, storage);
        if (rows.isEmpty() || !KIND.equals(rows.getFirst().get("storage_kind"))) {
            return null;
        }
        var row = rows.getFirst();
        requireOwner(jdbc, tenant, storage, row, lock);
        return text(row.get("physical_id"));
    }

    static Map<String, Object> requireOwner(JdbcTemplate jdbc, String tenant, String storage,
            Map<String, Object> row, String lock) {
        String key = text(row.get("physical_id"));
        if (!tenant.equals(text(row.get("tenant_id"))) || !storage.equals(text(row.get("storage_id")))
                || !"REGISTERED".equals(row.get("registration_state")) || row.get("fence_operation_id") != null
                || key == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        var owners = jdbc.queryForList("SELECT mount_state, tenant_id, storage_id FROM ma_storage_owner WHERE physical_id = ?"
                + " AND storage_kind = 'SSH_LOCAL'" + lock, bytes(key));
        if (owners.size() != 1 || !"READY".equals(owners.getFirst().get("mount_state"))
                || !tenant.equals(text(owners.getFirst().get("tenant_id")))
                || !storage.equals(text(owners.getFirst().get("storage_id")))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return owners.getFirst();
    }

    private static String text(Object value) {
        return value instanceof byte[] binary ? new String(binary, StandardCharsets.UTF_8) : (String) value;
    }

    private static String operationKey(String tenant, String id) {
        return ManagedIdentityRefs.tenantOperationRef(OPERATION, tenant, id);
    }

    private static byte[] bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }

    private static String encode(Map<String, Object> value) {
        try {
            return JSON.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(error);
        }
    }

    private static Map<String, Object> decode(String value) {
        try {
            return value == null ? new LinkedHashMap<>() : JSON.readValue(value, MAP);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(error);
        }
    }
}
