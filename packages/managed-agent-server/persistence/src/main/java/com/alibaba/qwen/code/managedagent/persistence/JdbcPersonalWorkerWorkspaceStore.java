package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort.PersonalWorkerStorage;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.dao.DeadlockLoserDataAccessException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

@Repository
public class JdbcPersonalWorkerWorkspaceStore implements PersonalWorkerWorkspaceRepository {
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final TransactionTemplate transaction;

    public JdbcPersonalWorkerWorkspaceStore(
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.json = json;
        this.transaction = new TransactionTemplate(manager);
    }

    @Override
    public RegisteredPersonalWorkspace registerWorkspace(
            String tenantId,
            String actorId,
            String nodeId,
            String canonicalRoot,
            String displayName,
            String platform,
            String markerId,
            String idempotencyKey) {
        byte[] physicalId =
                ManagedSchemaKeys.key(
                                tenantId,
                                PersonalWorkerModels.STORAGE_KIND_PERSONAL,
                                nodeId,
                                canonicalRoot)
                        .getBytes(StandardCharsets.UTF_8);
        for (int attempt = 0; attempt < 3; attempt++) {
            try {
                return registerWorkspaceOnce(
                        tenantId, actorId, nodeId, canonicalRoot, displayName, platform, markerId, physicalId);
            } catch (DuplicateKeyException concurrent) {
                return transaction.execute(
                        status -> lookupExistingWorkspaceOrConflict(
                                tenantId, actorId, nodeId, canonicalRoot, physicalId));
            } catch (DeadlockLoserDataAccessException | CannotAcquireLockException retryable) {
                if (attempt == 2) {
                    return transaction.execute(
                            status -> lookupExistingWorkspaceOrConflict(
                                    tenantId, actorId, nodeId, canonicalRoot, physicalId));
                }
            }
        }
        throw new ManagedAgentException(
                409,
                "storage_already_registered",
                "Personal worker directory is already registered.");
    }

    private RegisteredPersonalWorkspace registerWorkspaceOnce(
            String tenantId,
            String actorId,
            String nodeId,
            String canonicalRoot,
            String displayName,
            String platform,
            String markerId,
            byte[] physicalId) {
        return transaction.execute(
                status -> {
                    // Serialize concurrent first registrations for the same device on its
                    // existing parent row to prevent InnoDB gap-lock deadlocks on ma_storage_owner.
                    jdbc.query(
                            "SELECT node_id FROM ma_personal_worker_node"
                                    + " WHERE tenant_id=? AND node_id=? FOR UPDATE",
                            rs -> {},
                            tenantId,
                            nodeId);
                    RegisteredPersonalWorkspace existing =
                            findExistingWorkspaceByPhysicalId(
                                    tenantId, actorId, nodeId, canonicalRoot, physicalId, true);
                    if (existing != null) {
                        return existing;
                    }
                    String workspaceId = "ws_" + UUID.randomUUID();
                    String storageId = "pw_" + UUID.randomUUID();
                    String registrationId = UUID.randomUUID().toString();
                    Map<String, Object> registration = new LinkedHashMap<>();
                    registration.put("version", 1);
                    registration.put("nodeId", nodeId);
                    registration.put("actorId", actorId);
                    registration.put("canonicalRoot", canonicalRoot);
                    registration.put("platform", platform == null ? "" : platform);
                    registration.put("markerId", markerId == null ? "" : markerId);
                    jdbc.update(
                            "INSERT INTO ma_storage_owner (physical_id, storage_kind, tenant_id,"
                                    + " storage_id, mount_state, mount_revision, mount_root,"
                                    + " mount_host_id, mount_registration_id,"
                                    + " mount_completed_operation_id)"
                                    + " VALUES (?,?,?,?,'READY',1,?,?,?,?)",
                            physicalId,
                            PersonalWorkerModels.STORAGE_KIND_PERSONAL,
                            tenantId,
                            storageId,
                            canonicalRoot,
                            nodeId,
                            registrationId,
                            registrationId);
                    jdbc.update(
                            "INSERT INTO ma_storage (tenant_id, storage_id, physical_id,"
                                    + " storage_kind, registration_state, registration_revision,"
                                    + " registration_json, mount_revision, gmt_create, gmt_modified)"
                                    + " VALUES (?,?,?,?,'REGISTERED',1,?,1,"
                                    + ManagedSchemaTime.SQL_NOW
                                    + ","
                                    + ManagedSchemaTime.SQL_NOW
                                    + ")",
                            tenantId,
                            storageId,
                            physicalId,
                            PersonalWorkerModels.STORAGE_KIND_PERSONAL,
                            encode(registration));
                    jdbc.update(
                            "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                                    + " storage_id, display_name, config_ref, policy_ref, state)"
                                    + " VALUES (?,?,1,?,?,?,?,'ACTIVE')",
                            tenantId,
                            workspaceId,
                            storageId,
                            displayName,
                            WorkspaceExecutionProfile.CONFIG_REF,
                            WorkspaceExecutionProfile.POLICY_REF);
                    jdbc.update(
                            "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                                    + " VALUES (?,?,?,'OWNER')",
                            tenantId,
                            workspaceId,
                            actorId);
                    return new RegisteredPersonalWorkspace(
                            workspaceId, storageId, nodeId, canonicalRoot, displayName, true);
                });
    }

    private RegisteredPersonalWorkspace lookupExistingWorkspaceOrConflict(
            String tenantId, String actorId, String nodeId, String canonicalRoot, byte[] physicalId) {
        RegisteredPersonalWorkspace existing =
                findExistingWorkspaceByPhysicalId(
                        tenantId, actorId, nodeId, canonicalRoot, physicalId, false);
        if (existing != null) {
            return existing;
        }
        throw new ManagedAgentException(
                409,
                "storage_already_registered",
                "Personal worker directory is already registered.");
    }

    private RegisteredPersonalWorkspace findExistingWorkspaceByPhysicalId(
            String tenantId,
            String actorId,
            String nodeId,
            String canonicalRoot,
            byte[] physicalId,
            boolean forUpdate) {
        List<Map<String, Object>> existingOwner =
                jdbc.queryForList(
                        "SELECT tenant_id, storage_id, storage_kind"
                                + " FROM ma_storage_owner WHERE physical_id=?"
                                + (forUpdate ? " FOR UPDATE" : ""),
                        physicalId);
        if (existingOwner.isEmpty()) {
            return null;
        }
        String existingTenant = String.valueOf(existingOwner.getFirst().get("tenant_id"));
        String existingStorageId = String.valueOf(existingOwner.getFirst().get("storage_id"));
        if (!tenantId.equals(existingTenant)) {
            throw new ManagedAgentException(
                    409,
                    "storage_already_registered",
                    "Personal worker directory is already registered.");
        }
        List<Map<String, Object>> existingWorkspace =
                jdbc.queryForList(
                        "SELECT w.workspace_id, w.display_name, a.actor_id"
                                + " FROM ma_workspace w"
                                + " JOIN ma_workspace_access a"
                                + " ON a.tenant_id=w.tenant_id AND a.workspace_id=w.workspace_id"
                                + " WHERE w.tenant_id=? AND w.storage_id=? AND w.state='ACTIVE'"
                                + " AND a.actor_id=?",
                        tenantId,
                        existingStorageId,
                        actorId);
        if (!existingWorkspace.isEmpty()) {
            return new RegisteredPersonalWorkspace(
                    String.valueOf(existingWorkspace.getFirst().get("workspace_id")),
                    existingStorageId,
                    nodeId,
                    canonicalRoot,
                    String.valueOf(existingWorkspace.getFirst().get("display_name")),
                    false);
        }
        throw new ManagedAgentException(
                409,
                "storage_already_registered",
                "Personal worker directory is already registered.");
    }

    @Override
    public PersonalWorkerStorage findStorage(String tenantId, String workspaceId, String storageId) {
        if (tenantId == null || storageId == null) {
            return null;
        }
        List<Map<String, Object>> rows =
                jdbc.queryForList(
                        "SELECT s.storage_id, s.registration_json"
                                + " FROM ma_storage s"
                                + " WHERE s.tenant_id=? AND s.storage_id=? AND s.storage_kind=?"
                                + " AND s.registration_state='REGISTERED'",
                        tenantId,
                        storageId,
                        PersonalWorkerModels.STORAGE_KIND_PERSONAL);
        if (rows.isEmpty()) {
            return null;
        }
        Map<String, Object> reg = decode((String) rows.getFirst().get("registration_json"));
        String nodeId = string(reg, "nodeId");
        String actorId = string(reg, "actorId");
        String canonicalRoot = string(reg, "canonicalRoot");
        if (nodeId == null || actorId == null || canonicalRoot == null) {
            return null;
        }
        return new PersonalWorkerStorage(
                tenantId,
                workspaceId,
                storageId,
                nodeId,
                actorId,
                canonicalRoot,
                string(reg, "platform"),
                string(reg, "markerId"));
    }

    @Override
    public PersonalWorkerStorage findStorageByWorkspace(String tenantId, String workspaceId) {
        if (tenantId == null || workspaceId == null) {
            return null;
        }
        List<Map<String, Object>> rows =
                jdbc.queryForList(
                        "SELECT s.storage_id, s.registration_json"
                                + " FROM ma_workspace w"
                                + " JOIN ma_storage s ON s.tenant_id=w.tenant_id"
                                + " AND s.storage_id=w.storage_id"
                                + " WHERE w.tenant_id=? AND w.workspace_id=?"
                                + " AND s.storage_kind=? AND s.registration_state='REGISTERED'",
                        tenantId,
                        workspaceId,
                        PersonalWorkerModels.STORAGE_KIND_PERSONAL);
        if (rows.isEmpty()) {
            return null;
        }
        String storageId = String.valueOf(rows.getFirst().get("storage_id"));
        Map<String, Object> reg = decode((String) rows.getFirst().get("registration_json"));
        String nodeId = string(reg, "nodeId");
        String actorId = string(reg, "actorId");
        String canonicalRoot = string(reg, "canonicalRoot");
        if (nodeId == null || actorId == null || canonicalRoot == null) {
            return null;
        }
        return new PersonalWorkerStorage(
                tenantId,
                workspaceId,
                storageId,
                nodeId,
                actorId,
                canonicalRoot,
                string(reg, "platform"),
                string(reg, "markerId"));
    }

    @Override
    public PersonalWorkerStorage findStorageByStorageId(String tenantId, String storageId) {
        return findStorage(tenantId, null, storageId);
    }

    @Override
    public String findSessionActorId(String tenantId, String sessionId) {
        List<String> actors =
                jdbc.query(
                        "SELECT COALESCE(owner_actor_key, creator_actor_key) AS actor_key"
                                + " FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                        (rs, rowNum) -> rs.getString("actor_key"),
                        tenantId,
                        sessionId);
        return actors.isEmpty() ? null : actors.getFirst();
    }

    static Map<String, Object> requireOwner(
            JdbcTemplate jdbc, String tenant, String storage, Map<String, Object> row, String lock) {
        String key = text(row.get("physical_id"));
        if (!tenant.equals(text(row.get("tenant_id")))
                || !storage.equals(text(row.get("storage_id")))
                || !"REGISTERED".equals(row.get("registration_state"))
                || row.get("fence_operation_id") != null
                || key == null) {
            throw com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable();
        }
        var owners =
                jdbc.queryForList(
                        "SELECT mount_state, tenant_id, storage_id, mount_host_id"
                                + " FROM ma_storage_owner"
                                + " WHERE physical_id = ? AND storage_kind = ?"
                                + lock,
                        key.getBytes(StandardCharsets.UTF_8),
                        PersonalWorkerModels.STORAGE_KIND_PERSONAL);
        if (owners.size() != 1
                || !"READY".equals(owners.getFirst().get("mount_state"))
                || !tenant.equals(text(owners.getFirst().get("tenant_id")))
                || !storage.equals(text(owners.getFirst().get("storage_id")))) {
            throw com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable();
        }
        return owners.getFirst();
    }

    static boolean verify(
            JdbcTemplate jdbc,
            com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding binding) {
        return verify(jdbc, binding, true);
    }

    static boolean verify(
            JdbcTemplate jdbc,
            com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding binding,
            boolean enabled) {
        var rows =
                jdbc.queryForList(
                        "SELECT storage_id, tenant_id, registration_state, registration_json,"
                                + " fence_operation_id, physical_id FROM ma_storage"
                                + " WHERE tenant_id = ? AND storage_id = ? AND storage_kind = ?",
                        binding.getTenantId(),
                        binding.getStorageId(),
                        PersonalWorkerModels.STORAGE_KIND_PERSONAL);
        if (rows.isEmpty()) {
            return false;
        }
        if (!enabled) {
            throw com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable();
        }
        Map<String, Object> row = rows.getFirst();
        Map<String, Object> owner =
                requireOwner(jdbc, binding.getTenantId(), binding.getStorageId(), row, "");
        String nodeId = text(owner.get("mount_host_id"));
        String actorId = registrationField(row.get("registration_json"), "actorId");
        if (nodeId == null || actorId == null) {
            throw com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable();
        }
        Long activeNodes =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_personal_worker_node"
                                + " WHERE tenant_id = ? AND node_id = ? AND actor_id = ?"
                                + " AND state = 'ACTIVE'",
                        Long.class,
                        binding.getTenantId(),
                        nodeId,
                        actorId);
        if (activeNodes == null || activeNodes != 1L) {
            throw com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable();
        }
        return true;
    }

    static void requireActorOwns(
            JdbcTemplate jdbc,
            com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding binding,
            String actorId) {
        if (binding == null) {
            return;
        }
        var rows =
                jdbc.queryForList(
                        "SELECT registration_json FROM ma_storage"
                                + " WHERE tenant_id = ? AND storage_id = ? AND storage_kind = ?",
                        binding.getTenantId(),
                        binding.getStorageId(),
                        PersonalWorkerModels.STORAGE_KIND_PERSONAL);
        if (rows.isEmpty()) {
            return;
        }
        String regJson = text(rows.getFirst().get("registration_json"));
        String ownerActor = registrationField(regJson, "actorId");
        String nodeId = registrationField(regJson, "nodeId");
        if (ownerActor == null || nodeId == null || actorId == null || !ownerActor.equals(actorId)) {
            throw com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable();
        }
        Long activeNodes =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_personal_worker_node"
                                + " WHERE tenant_id = ? AND node_id = ? AND actor_id = ?"
                                + " AND state = 'ACTIVE'",
                        Long.class,
                        binding.getTenantId(),
                        nodeId,
                        actorId);
        if (activeNodes == null || activeNodes != 1L) {
            throw com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable();
        }
    }

    private static String registrationField(Object raw, String field) {
        String text = text(raw);
        if (text == null || text.isBlank()) {
            return null;
        }
        try {
            var node = new ObjectMapper().readTree(text);
            String value = node.path(field).asText("");
            return value.isBlank() ? null : value;
        } catch (IOException error) {
            return null;
        }
    }

    private static String text(Object value) {
        return value instanceof byte[] binary
                ? new String(binary, StandardCharsets.UTF_8)
                : (String) value;
    }

    private String encode(Map<String, Object> value) {
        try {
            return json.writeValueAsString(value);
        } catch (IOException error) {
            throw new UncheckedIOException("Failed to serialize personal worker storage registration", error);
        }
    }

    private Map<String, Object> decode(String raw) {
        if (raw == null || raw.isBlank()) {
            return Map.of();
        }
        try {
            return json.readValue(raw, MAP_TYPE);
        } catch (IOException error) {
            throw new UncheckedIOException("Failed to decode personal worker storage registration", error);
        }
    }

    private static String string(Map<String, Object> map, String key) {
        Object value = map.get(key);
        return value instanceof String s && !s.isBlank() ? s : null;
    }
}
