package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

/** Offline reconciliation of the original Git step after a proven host reboot. */
public final class WorkspaceMaintenanceRecovery {
    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(DeserializationFeature.USE_LONG_FOR_INTS)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION);
    private static final String WORK_KIND = "RECOVERY_EVIDENCE";
    private static final String[] MOUNT_FIELDS = {"physical_id", "mount_revision", "mount_root",
            "mount_host_id", "mount_device", "mount_inode", "mount_birth_time", "mount_registration_id"};
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final WorkspaceStorageGuard guard;

    public WorkspaceMaintenanceRecovery(JdbcTemplate jdbc, PlatformTransactionManager manager, WorkspaceStorageGuard guard) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.guard = guard;
    }

    static String recordStart(JdbcTemplate jdbc, ContextBinding binding, String maintenance, long generation) {
        var operations = new WorkspaceOperations(jdbc, binding.getTenantId());
        String slot = target(maintenance, generation);
        var current = currentStep(jdbc, binding, maintenance, generation, true);
        if (current != null && "EXECUTING".equals(current.get("state"))) {
            throw blocked();
        }
        var owner = owner(jdbc, binding, true);
        var operationKind = kind(jdbc, binding, maintenance);
        var child = operationKind == WorkspaceOperations.Kind.CHILD_WORKSPACE
                ? WorkspaceOperations.rows(jdbc, "SELECT parent_session_id FROM ma_workspace WHERE tenant_id = ?"
                        + " AND child_workspace_id = ? AND workspace_kind = 'CHILD_GIT'", binding.getTenantId(), maintenance)
                : WorkspaceOperations.rows(jdbc, "SELECT session_id AS parent_session_id FROM ma_operation WHERE tenant_id = ?"
                        + " AND operation_id = ? AND operation_kind = ?", binding.getTenantId(), maintenance, operationKind.name());
        if (owner == null || child.size() != 1 || !maintenance.equals(owner.get("maintenance_id"))
                || !(owner.get("maintenance_generation") instanceof Number saved) || saved.longValue() != generation) {
            throw blocked();
        }
        String session = (String) child.getFirst().get("parent_session_id");
        String execution = UUID.randomUUID().toString();
        String step = stepTarget(maintenance, generation, execution);
        Map<String, Object> identity = WorkspaceOperations.values("schemaVersion", 1, "kind", operationKind == WorkspaceOperations.Kind.CHILD_WORKSPACE ? "child-git-maintenance" : "session-git-maintenance",
                "maintenanceId", maintenance, "generation", generation, "executionId", execution,
                "tenantId", binding.getTenantId(), "workspaceId", binding.getWorkspaceId(),
                "workspaceGeneration", binding.getWorkspaceGeneration(), "storageId", binding.getStorageId(), "holderKey", owner.get("holder_id"),
                "mount", mount(owner), "host", nativeHost());
        byte[] bytes = bytes(identity);
        String resource = WorkspaceEvidenceResources.publish(jdbc, binding.getTenantId(), binding.getWorkspaceId(), session, step, bytes);
        operations.insertWork(operationKind, maintenance, WORK_KIND, step, session,
                WorkspaceOperations.values("execution_id", execution, "evidence_resource_ref", resource,
                        "evidence_sha256", WorkspaceEvidenceResources.digest(bytes)), "EXECUTING");
        var pointer = WorkspaceOperations.values("execution_id", execution, "step_target", step);
        if (operations.findWork(operationKind, maintenance, WORK_KIND, slot, true) == null) {
            operations.insertWork(operationKind, maintenance, WORK_KIND, slot, session, pointer, "INDEX");
        } else {
            operations.updateWork(operationKind, maintenance, WORK_KIND, slot, pointer);
        }
        return execution;
    }

    static boolean recordReturned(JdbcTemplate jdbc, ContextBinding binding, String maintenance, long generation, String execution) {
        var work = currentStep(jdbc, binding, maintenance, generation, true);
        if (work == null || !"EXECUTING".equals(work.get("state")) || !execution.equals(work.get("execution_id"))) {
            return false;
        }
        new WorkspaceOperations(jdbc, binding.getTenantId()).updateWork(kind(jdbc, binding, maintenance), maintenance, WORK_KIND,
                stepTarget(maintenance, generation, execution), Map.of("state", "RETURNED"));
        return true;
    }

    private static Map<String, Object> currentStep(JdbcTemplate jdbc, ContextBinding binding, String maintenance, long generation, boolean lock) {
        var operations = new WorkspaceOperations(jdbc, binding.getTenantId());
        var slot = operations.findWork(kind(jdbc, binding, maintenance), maintenance, WORK_KIND, target(maintenance, generation), lock);
        if (slot == null) {
            return null;
        }
        String execution = (String) slot.get("execution_id");
        if (execution == null || !"INDEX".equals(slot.get("state"))
                || !stepTarget(maintenance, generation, execution).equals(slot.get("step_target"))) {
            throw blocked();
        }
        return operations.findWork(kind(jdbc, binding, maintenance), maintenance, WORK_KIND, (String) slot.get("step_target"), lock);
    }

    static boolean stopped(JdbcTemplate jdbc, ContextBinding binding, String maintenance, long generation) {
        var step = currentStep(jdbc, binding, maintenance, generation, true);
        return step != null && "STOPPED".equals(step.get("state"));
    }

    public Map<String, Object> inspect(ContextBinding binding, String maintenance, long generation) {
        var work = currentStep(jdbc, binding, maintenance, generation, false);
        if (work == null) {
            throw blocked();
        }
        Map<String, Object> original = identity(work);
        validateIdentity(binding, maintenance, generation, original, kind(jdbc, binding, maintenance));
        Map<String, Object> result = new LinkedHashMap<>(original);
        result.put("state", work.get("state"));
        result.put("recoveryBlocker", "EXECUTING".equals(work.get("state")) ? "maintenance_stop_unverified" : null);
        return result;
    }

    public Map<String, Object> reconcileAfterReboot(ContextBinding binding, String maintenance, long generation, String executionId) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        if (guard == null || !guard.enabled()) {
            throw blocked();
        }
        Map<String, Object> observedHost = nativeHost();
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, binding.getTenantId());
            var operations = new WorkspaceOperations(jdbc, binding.getTenantId());
            var work = operations.findWork(kind(jdbc, binding, maintenance), maintenance, WORK_KIND, stepTarget(maintenance, generation, executionId), true);
            if (work == null) {
                throw blocked();
            }
            var original = identity(work);
            validateIdentity(binding, maintenance, generation, original, kind(jdbc, binding, maintenance));
            if (!executionId.equals(original.get("executionId"))) {
                throw blocked();
            }
            if ("STOPPED".equals(work.get("state"))) {
                return inspect(binding, maintenance, generation);
            }
            var current = currentStep(jdbc, binding, maintenance, generation, true);
            if (!"EXECUTING".equals(work.get("state")) || current == null || !executionId.equals(current.get("execution_id"))) {
                throw blocked();
            }
            var before = JSON.convertValue(original.get("host"), new TypeReference<Map<String, Object>>() { });
            if (!Boolean.TRUE.equals(before.get("available")) || !Boolean.TRUE.equals(observedHost.get("available"))
                    || !before.get("hostId").equals(observedHost.get("hostId"))
                    || before.get("bootId").equals(observedHost.get("bootId"))) {
                throw blocked();
            }
            var held = owner(jdbc, binding, true);
            if (held == null || !maintenance.equals(held.get("maintenance_id"))
                    || !(held.get("maintenance_generation") instanceof Number saved) || saved.longValue() != generation
                    || !original.get("holderKey").equals(held.get("holder_id"))
                    || !JSON.valueToTree(original.get("mount")).equals(JSON.valueToTree(mount(held)))) {
                throw blocked();
            }
            guard.verifyMaintenanceRecovery(binding);
            var operation = operations.find(kind(jdbc, binding, maintenance), maintenance, true);
            if (operation == null) {
                throw blocked();
            }
            String proofTarget = maintenance + ":" + generation + ":" + executionId + ":stopped";
            byte[] proof = bytes(WorkspaceOperations.values("schemaVersion", 1, "kind", "trusted-host-reboot",
                    "original", original, "observedHost", observedHost));
            String session = (String) work.get("session_id");
            String resource = WorkspaceEvidenceResources.publish(jdbc, binding.getTenantId(), binding.getWorkspaceId(), session, proofTarget, proof);
            operations.insertWork(kind(jdbc, binding, maintenance), maintenance, WORK_KIND, proofTarget, session,
                    WorkspaceOperations.values("evidence_resource_ref", resource, "evidence_sha256", WorkspaceEvidenceResources.digest(proof)), "STOPPED");
            operations.updateWork(kind(jdbc, binding, maintenance), maintenance, WORK_KIND, stepTarget(maintenance, generation, executionId), Map.of("state", "STOPPED"));
            if (jdbc.update("UPDATE ma_storage_owner SET holder_id = NULL, maintenance_id = NULL, maintenance_generation = NULL"
                            + " WHERE physical_id = ? AND maintenance_id = ? AND maintenance_generation = ? AND holder_id = ?",
                    JdbcWorkspaceExecutionStore.storageKey(jdbc, binding), maintenance, generation, original.get("holderKey")) != 1
                    || jdbc.update("UPDATE ma_operation SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", claim_owner = NULL, claim_until = NULL WHERE operation_ref = ? AND claim_generation = ?", operations.key(kind(jdbc, binding, maintenance), maintenance), generation) != 1) {
                throw blocked();
            }
            return inspect(binding, maintenance, generation);
        });
    }

    public static SessionWorktreeStore.Plan sessionWorktreePlan(JdbcTemplate jdbc, String tenant,
            String operationId) {
        var rows = jdbc.queryForList("SELECT worktree_id, plan_json FROM ma_session_worktree"
                + " WHERE tenant_id = ? AND operation_id = ?", tenant, operationId);
        if (rows.size() != 1) {
            throw blocked();
        }
        return parseWorktreePlan(rows.getFirst());
    }

    private static SessionWorktreeStore.Plan parseWorktreePlan(Map<String, Object> row) {
        if (!(row.get("worktree_id") instanceof String worktreeId)
                || !(row.get("plan_json") instanceof String encoded)) {
            throw blocked();
        }
        try {
            var plan = JSON.readValue(encoded, SessionWorktreeStore.Plan.class);
            if (!worktreeId.equals(plan.worktreeId())) {
                throw blocked();
            }
            return plan;
        } catch (IOException | RuntimeException failure) {
            throw blocked();
        }
    }

    /** The original execution step of a held SSH worktree maintenance hold. */
    public String pendingSshExecution(ContextBinding binding, String maintenance, long generation) {
        if (kind(jdbc, binding, maintenance) != WorkspaceOperations.Kind.SESSION_WORKTREE) {
            throw blocked();
        }
        var work = currentStep(jdbc, binding, maintenance, generation, false);
        if (work == null || !"EXECUTING".equals(work.get("state"))) {
            throw blocked();
        }
        var original = identity(work);
        validateIdentity(binding, maintenance, generation, original, WorkspaceOperations.Kind.SESSION_WORKTREE);
        if (!(original.get("executionId") instanceof String execution) || execution.isBlank()) {
            throw blocked();
        }
        return execution;
    }

    /**
     * Releases a held SSH worktree maintenance step once the original remote
     * node proved the step stopped. The proof must bind the registered node,
     * the worktree, the operation ID, the original execution and the
     * generation; a control-plane restart alone is never accepted.
     */
    public Map<String, Object> reconcileAfterSshStop(ContextBinding binding, String maintenance,
            long generation, String executionId, Map<String, Object> proof) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, binding.getTenantId());
            var worktreeRows = jdbc.queryForList("SELECT worktree_id, plan_json FROM ma_session_worktree"
                    + " WHERE tenant_id = ? AND operation_id = ? FOR UPDATE", binding.getTenantId(), maintenance);
            if (worktreeRows.size() != 1) {
                throw blocked();
            }
            var plan = parseWorktreePlan(worktreeRows.getFirst());
            if (!plan.isSsh() || !binding.getTenantId().equals(plan.tenantId())
                    || !binding.getWorkspaceId().equals(plan.workspaceId())
                    || binding.getWorkspaceGeneration() != plan.workspaceGeneration()
                    || !binding.getStorageId().equals(plan.storageId())) {
                throw blocked();
            }
            var operations = new WorkspaceOperations(jdbc, binding.getTenantId());
            var kind = kind(jdbc, binding, maintenance);
            if (kind != WorkspaceOperations.Kind.SESSION_WORKTREE) {
                throw blocked();
            }
            var work = operations.findWork(kind, maintenance, WORK_KIND,
                    stepTarget(maintenance, generation, executionId), true);
            if (work == null) {
                throw blocked();
            }
            var original = identity(work);
            validateIdentity(binding, maintenance, generation, original, kind);
            if (!executionId.equals(original.get("executionId"))) {
                throw blocked();
            }
            if ("STOPPED".equals(work.get("state"))) {
                return inspect(binding, maintenance, generation);
            }
            var current = currentStep(jdbc, binding, maintenance, generation, true);
            if (!"EXECUTING".equals(work.get("state")) || current == null
                    || !executionId.equals(current.get("execution_id"))) {
                throw blocked();
            }
            var held = owner(jdbc, binding, true);
            if (held == null || !maintenance.equals(held.get("maintenance_id"))
                    || !(held.get("maintenance_generation") instanceof Number saved)
                    || saved.longValue() != generation
                    || !original.get("holderKey").equals(held.get("holder_id"))
                    || !JSON.valueToTree(original.get("mount")).equals(JSON.valueToTree(mount(held)))
                    || !"SSH_LOCAL".equals(held.get("storage_kind"))) {
                throw blocked();
            }
            requireRemoteStopped(binding, original, maintenance, plan.worktreeId(), generation,
                    executionId, proof);
            String proofTarget = maintenance + ":" + generation + ":" + executionId + ":stopped";
            byte[] evidence = bytes(WorkspaceOperations.values("schemaVersion", 1,
                    "kind", "ssh-remote-stop", "original", original, "proof", proof));
            String session = (String) work.get("session_id");
            String resource = WorkspaceEvidenceResources.publish(jdbc, binding.getTenantId(),
                    binding.getWorkspaceId(), session, proofTarget, evidence);
            operations.insertWork(kind, maintenance, WORK_KIND, proofTarget, session,
                    WorkspaceOperations.values("evidence_resource_ref", resource,
                            "evidence_sha256", WorkspaceEvidenceResources.digest(evidence)), "STOPPED");
            operations.updateWork(kind, maintenance, WORK_KIND,
                    stepTarget(maintenance, generation, executionId), Map.of("state", "STOPPED"));
            if (jdbc.update("UPDATE ma_storage_owner SET holder_id = NULL, maintenance_id = NULL, maintenance_generation = NULL"
                            + " WHERE physical_id = ? AND maintenance_id = ? AND maintenance_generation = ? AND holder_id = ?",
                    JdbcWorkspaceExecutionStore.storageKey(jdbc, binding), maintenance, generation,
                    original.get("holderKey")) != 1
                    || jdbc.update("UPDATE ma_operation SET gmt_modified = " + ManagedSchemaTime.SQL_NOW
                            + ", claim_owner = NULL, claim_until = NULL WHERE operation_ref = ? AND claim_generation = ?",
                    operations.key(kind, maintenance), generation) != 1) {
                throw blocked();
            }
            return inspect(binding, maintenance, generation);
        });
    }

    private void requireRemoteStopped(ContextBinding binding, Map<String, Object> original,
            String maintenance, String worktreeId, long generation, String executionId,
            Map<String, Object> proof) {
        if (proof == null || !Boolean.TRUE.equals(proof.get("stopped"))
                || !(proof.get("version") instanceof Number version) || version.intValue() != 1
                || !(proof.get("nodeId") instanceof String nodeId) || !nodeId.equals(sshNodeId(binding))
                || !(proof.get("hostId") instanceof String hostId) || hostId.isBlank()
                || !(original.get("mount") instanceof Map<?, ?> mount)
                || !hostId.equals(mount.get("mount_host_id"))
                || !(proof.get("generation") instanceof Number saved) || saved.longValue() != generation
                || !executionId.equals(proof.get("execution"))
                || !worktreeId.equals(proof.get("worktreeId"))
                || !maintenance.equals(proof.get("operationId"))) {
            throw blocked();
        }
        Object lease = proof.get("lease");
        if (lease instanceof Map<?, ?> held) {
            if (!executionId.equals(held.get("execution"))
                    || !(held.get("generation") instanceof Number leaseGeneration)
                    || leaseGeneration.longValue() != generation
                    || !worktreeId.equals(held.get("worktreeId"))
                    || !maintenance.equals(held.get("operationId"))) {
                throw blocked();
            }
        }
    }

    private String sshNodeId(ContextBinding binding) {
        var rows = jdbc.queryForList("SELECT storage_kind, registration_json FROM ma_storage"
                + " WHERE tenant_id = ? AND storage_id = ?", binding.getTenantId(), binding.getStorageId());
        if (rows.size() != 1 || !"SSH_LOCAL".equals(rows.getFirst().get("storage_kind"))
                || !(rows.getFirst().get("registration_json") instanceof String encoded)) {
            throw blocked();
        }
        try {
            var registration = JSON.readValue(encoded,
                    new TypeReference<Map<String, Object>>() { });
            if (!(registration.get("nodeId") instanceof String nodeId) || nodeId.isBlank()) {
                throw blocked();
            }
            return nodeId;
        } catch (IOException exception) {
            throw blocked();
        }
    }

    private Map<String, Object> identity(Map<String, Object> work) {
        try {
            return JSON.readValue(WorkspaceEvidenceResources.read(jdbc, (String) work.get("evidence_resource_ref"), (String) work.get("evidence_sha256")), new TypeReference<>() { });
        } catch (IOException exception) {
            throw blocked();
        }
    }

    private static void validateIdentity(ContextBinding binding, String maintenance, long generation, Map<String, Object> original, WorkspaceOperations.Kind kind) {
        if (!(original.get("schemaVersion") instanceof Number version) || version.intValue() != 1
                || !(kind == WorkspaceOperations.Kind.CHILD_WORKSPACE ? "child-git-maintenance" : "session-git-maintenance").equals(original.get("kind"))
                || !(original.get("executionId") instanceof String execution) || execution.isBlank()
                || !binding.getTenantId().equals(original.get("tenantId")) || !binding.getStorageId().equals(original.get("storageId"))
                || !binding.getWorkspaceId().equals(original.get("workspaceId"))
                || !(original.get("workspaceGeneration") instanceof Number workspaceGeneration)
                || binding.getWorkspaceGeneration() != workspaceGeneration.longValue()
                || !maintenance.equals(original.get("maintenanceId")) || !(original.get("generation") instanceof Number saved)
                || saved.longValue() != generation) {
            throw blocked();
        }
    }

    static WorkspaceOperations.Kind kind(JdbcTemplate jdbc, ContextBinding binding, String maintenance) {
        // Global operation_id lookup is intentional: refuse Git IDs regardless of tenant scope.
        if (!jdbc.queryForList("SELECT operation_id FROM ma_workspace_git_journal WHERE operation_id = ?",
                String.class, maintenance).isEmpty()) {
            throw blocked();
        }
        var kinds = jdbc.queryForList("SELECT operation_kind FROM ma_operation WHERE tenant_id = ? AND operation_id = ?"
                + " AND operation_kind IN ('CHILD_WORKSPACE','SESSION_WORKTREE')", String.class, binding.getTenantId(), maintenance);
        if (kinds.size() != 1) {
            throw blocked();
        }
        return WorkspaceOperations.Kind.valueOf(kinds.getFirst());
    }

    private static Map<String, Object> owner(JdbcTemplate jdbc, ContextBinding binding, boolean lock) {
        var rows = WorkspaceOperations.rows(jdbc, "SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner WHERE physical_id = ? AND storage_kind IN ('LOCAL', 'SSH_LOCAL')"
                + (lock ? " FOR UPDATE" : ""), JdbcWorkspaceExecutionStore.storageKey(jdbc, binding));
        return rows.size() == 1 ? rows.getFirst() : null;
    }

    private static Map<String, Object> mount(Map<String, Object> owner) {
        Map<String, Object> result = new LinkedHashMap<>();
        for (String field : MOUNT_FIELDS) {
            result.put(field, owner.get(field));
        }
        return result;
    }

    private static Map<String, Object> nativeHost() {
        try {
            String host = Files.readString(Path.of("/etc/machine-id")).strip();
            String boot = Files.readString(Path.of("/proc/sys/kernel/random/boot_id")).strip();
            String pid = Files.readSymbolicLink(Path.of("/proc/self/ns/pid")).toString();
            String time = Files.readSymbolicLink(Path.of("/proc/self/ns/time")).toString();
            if (!host.matches("[a-f0-9]{32}") || !boot.matches("[a-f0-9-]{36}") || !pid.matches("pid:\\[[0-9]+]")
                    || !time.matches("time:\\[[0-9]+]")) {
                throw blocked();
            }
            return Map.of("available", true, "hostId", host, "bootId", boot, "pidNamespace", pid, "timeNamespace", time);
        } catch (IOException | RuntimeException unavailable) {
            return Map.of("available", false);
        }
    }

    private static byte[] bytes(Object value) {
        try {
            return JSON.writeValueAsBytes(value);
        } catch (IOException exception) {
            throw blocked();
        }
    }

    private static String stepTarget(String maintenance, long generation, String execution) {
        return target(maintenance, generation) + ":" + execution;
    }

    private static String target(String maintenance, long generation) {
        return maintenance + ":" + generation;
    }

    private static RuntimeBrokerException blocked() {
        return new RuntimeBrokerException(409, "maintenance_stop_unverified", "The original Git step needs trusted physical stop evidence.", false);
    }
}
