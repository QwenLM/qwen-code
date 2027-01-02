package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.UUID;
import java.util.function.Consumer;

import static com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore.busy;
import static com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.identity;

public final class WorkspaceGitFence {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final WorkspaceStorageGuard guard;
    private final WorktreeFiles worktrees;
    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

    public WorkspaceGitFence(JdbcTemplate jdbc, PlatformTransactionManager manager,
            WorkspaceStorageGuard guard, WorktreeFiles worktrees) {
        this.worktrees = worktrees;
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        this.guard = guard;
    }

    public void checkIdle(ContextBinding binding, String physicalId) {
        if (binding == null || physicalId == null || physicalId.isBlank()) {
            throw busy();
        }
        requireOwnerIdle(binding, physicalId);
        requireIdle(binding, physicalId);
    }

    public String acquire(ContextBinding binding, String physicalId, String commonId, String worktreeId,
            String operationId, long generation, Consumer<String> recordStart) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        String execution = UUID.randomUUID().toString().replace("-", "");
        String holder = holder(binding, physicalId, commonId, worktreeId, operationId, generation, execution);
        return transaction.execute(status -> {
            String tenant = binding.getTenantId();
            String storage = binding.getStorageId();
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant);
            if (!storage.startsWith("created-") || !binding.getWorkspaceId().equals("workspace-" + storage.substring(8))
                    || jdbc.queryForList("SELECT 1 FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?"
                            + " AND storage_id = ? AND workspace_generation = ? AND state = 'ACTIVE' AND workspace_kind = 'ROOT' FOR UPDATE",
                            Integer.class, tenant, binding.getWorkspaceId(), storage, binding.getWorkspaceGeneration()).size() != 1) {
                throw busy();
            }
            if (jdbc.queryForList("SELECT 1 FROM ma_storage WHERE physical_id = ? LIMIT 2 FOR UPDATE",
                    Integer.class, identity(physicalId)).size() != 1) {
                throw busy();
            }
            var alias = LocalStorageOwners.alias(jdbc, tenant, storage, false);
            if (alias == null || !physicalId.equals(alias.get("physical_id"))
                    || !"REGISTERED".equals(alias.get("registration_state")) || alias.get("fence_operation_id") != null
                    || !guard.enabled()) {
                throw busy();
            }
            if (jdbc.update("UPDATE ma_storage_owner SET holder_id = ?, maintenance_id = ?, maintenance_generation = ?"
                    + " WHERE physical_id = ? AND tenant_id = ? AND storage_id = ? AND storage_kind = 'LOCAL'"
                    + " AND mount_state = 'READY' AND mount_operation_id IS NULL AND member_count = 0"
                    + " AND holder_id IS NULL AND maintenance_id IS NULL AND maintenance_generation IS NULL"
                    + " AND binding_id IS NULL AND runtime_generation IS NULL AND runtime_session_id IS NULL",
                    identity(holder), operationId, generation, identity(physicalId), tenant, storage) != 1) {
                throw busy();
            }
            requireIdle(binding, physicalId);
            verifyRepository(binding, physicalId, commonId, worktreeId);
            recordStart.accept(execution);
            return execution;
        });
    }

    public void release(ContextBinding binding, String physicalId, String commonId, String worktreeId,
            String operationId, long generation, String executionId, Runnable settle) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        String holder = holder(binding, physicalId, commonId, worktreeId, operationId, generation, executionId);
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, binding.getTenantId());
            String match = " WHERE physical_id = ? AND holder_id = ? AND maintenance_id = ? AND maintenance_generation = ?";
            Object[] args = {identity(physicalId), identity(holder), operationId, generation};
            if (jdbc.queryForList("SELECT 1 FROM ma_storage_owner" + match + " FOR UPDATE", Integer.class, args).size() != 1) {
                throw busy();
            }
            settle.run();
            if (jdbc.update("UPDATE ma_storage_owner SET holder_id = NULL, maintenance_id = NULL, maintenance_generation = NULL"
                    + match, args) != 1) {
                throw busy();
            }
        });
    }

    private static String holder(ContextBinding binding, String physical, String common, String checkout,
            String operation, long generation, String execution) {
        if (generation <= 0 || operation == null || !operation.matches("[0-9a-f]{32}")
                || execution == null || !execution.matches("[0-9a-f]{32}")) {
            throw busy();
        }
        return StorageOwnerMembership.gitHolder(ManagedSchemaKeys.key(binding.getContextDigest(), physical,
                common, checkout, operation, Long.toString(generation), execution));
    }

    private void requireIdle(ContextBinding binding, String physical) {
        String tenant = binding.getTenantId();
        String storage = binding.getStorageId();
        // Every new admission takes the owner lock. Current committed reads avoid reversing session/binding locks.
        refuse("SELECT 1 FROM ma_workspace WHERE tenant_id = ? AND storage_id = ? AND workspace_id <> ?"
                + " AND (workspace_kind <> 'CHILD_GIT' OR child_state IS NULL OR child_state <> 'discarded')",
                tenant, storage, binding.getWorkspaceId());
        refuse("SELECT 1 FROM ma_operation_work WHERE physical_id = ? AND work_kind = 'RUNTIME_BINDING'"
                + " AND state = 'CONTROL_DISPATCH'", identity(physical));
        refuse("SELECT 1 FROM ma_session WHERE tenant_id = ? AND workspace_storage_id = ? AND status = 'IMPORTING'",
                tenant, storage);
        refuse("SELECT 1 FROM ma_turn t JOIN ma_session s ON t.tenant_id = s.tenant_id AND t.session_id = s.session_id"
                + " WHERE s.tenant_id = ? AND s.workspace_storage_id = ?"
                + " AND s.status NOT IN ('CLOSED', 'ARCHIVED', 'DELETED')"
                + " AND t.status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')",
                tenant, storage);
        refuse("SELECT 1 FROM ma_user_message m JOIN ma_session s ON m.tenant_id = s.tenant_id"
                + " AND m.session_id = s.session_id WHERE s.tenant_id = ? AND s.workspace_storage_id = ?"
                + " AND s.status NOT IN ('CLOSED', 'ARCHIVED', 'DELETED')"
                + " AND m.state IN ('queued', 'claimed', 'recovery_blocked')",
                tenant, storage);
        var pendingActions = jdbc.queryForList("SELECT r.options_json FROM ma_session_record r"
                + " JOIN ma_session s ON r.tenant_id = s.tenant_id AND r.session_id = s.session_id"
                + " WHERE s.tenant_id = ? AND s.workspace_storage_id = ?"
                + " AND s.status NOT IN ('CLOSED', 'ARCHIVED', 'DELETED')"
                + " AND r.record_kind = 'ACTION' AND r.state = 'requested'",
                String.class, tenant, storage);
        if (!pendingActions.isEmpty()) {
            Long dbNow = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
            long now = dbNow == null ? Long.MIN_VALUE : dbNow;
            for (String options : pendingActions) {
                if (unexpiredAction(options, now)) {
                    throw busy();
                }
            }
        }
        refuse("SELECT 1 FROM ma_operation o JOIN ma_session s ON o.tenant_id = s.tenant_id"
                + " AND o.session_id = s.session_id WHERE s.tenant_id = ? AND s.workspace_storage_id = ?"
                + " AND o.scope_kind = 'SESSION' AND o.operation_kind IN " + AgentStoreRows.SESSION_OPERATION_KINDS
                + " AND o.state NOT IN ('COMPLETED', 'FAILED')", tenant, storage);
        refuse("SELECT 1 FROM ma_request_receipt c JOIN ma_session s ON c.tenant_id = s.tenant_id"
                + " AND c.session_id = s.session_id WHERE s.tenant_id = ? AND s.workspace_storage_id = ?"
                + " AND s.status NOT IN ('CLOSED', 'ARCHIVED', 'DELETED')"
                + " AND c.namespace = 'SESSION_COMMAND' AND c.state = 'PENDING'",
                tenant, storage);
        refuse("SELECT 1 FROM ma_runtime_session r LEFT JOIN ma_runtime_binding b ON b.binding_id = r.binding_id"
                + " WHERE r.execution_storage_id = ? OR ((r.session_state NOT IN ('RELEASED', 'FAILED') OR r.mount_operation_id IS NOT NULL)"
                + " AND ((b.tenant_id = ? AND b.storage_id = ?) OR (r.tenant_id = ? AND r.workspace_id = ?)))",
                identity(physical), tenant, storage, tenant, binding.getWorkspaceId());
        refuse("SELECT 1 FROM ma_runtime_binding b JOIN ma_tool_execution e ON b.binding_id = e.binding_id"
                + " WHERE b.tenant_id = ? AND (b.storage_id = ? OR (b.storage_id IS NULL AND b.workspace_id = ?))"
                + " AND e.execution_state NOT IN ('SETTLED', 'ABANDONED')", tenant, storage, binding.getWorkspaceId());
    }

    private void requireOwnerIdle(ContextBinding binding, String physical) {
        Integer taken = jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner WHERE physical_id = ?"
                + " AND tenant_id = ? AND storage_id = ? AND storage_kind = 'LOCAL'"
                + " AND (mount_state <> 'READY' OR mount_operation_id IS NOT NULL OR member_count <> 0"
                + " OR holder_id IS NOT NULL OR maintenance_id IS NOT NULL OR maintenance_generation IS NOT NULL"
                + " OR binding_id IS NOT NULL OR runtime_generation IS NOT NULL OR runtime_session_id IS NOT NULL)",
                Integer.class, identity(physical), binding.getTenantId(), binding.getStorageId());
        if (taken == null || taken != 0) {
            throw busy();
        }
    }

    private static boolean unexpiredAction(String options, long now) {
        if (options == null) {
            return true;
        }
        try {
            var tree = JSON.readTree(options);
            if (tree == null) {
                return true;
            }
            var expiresAt = tree.path("expiresAt");
            return !expiresAt.isIntegralNumber() || !expiresAt.canConvertToLong() || expiresAt.longValue() > now;
        } catch (IOException error) {
            return true;
        }
    }

    private void refuse(String sql, Object... args) {
        if (!jdbc.queryForList(sql + " LIMIT 1", Integer.class, args).isEmpty()) {
            throw busy();
        }
    }

    private void verifyRepository(ContextBinding binding, String physical, String common, String checkout) {
        String tenant = binding.getTenantId();
        String storage = binding.getStorageId();
        Path root = guard.createdStorageRoot(tenant, storage);
        if (root == null || !root.equals(guard.verifiedRootForRead(binding))
                || !physical.equals(LocalStorageOwners.physicalKey(guard.identity(root)))) {
            throw busy();
        }
        Path selected = root.resolve(binding.getCwdRelative()).normalize();
        var sessions = jdbc.query("SELECT w.*, o.claim_owner, o.claim_generation, o.claim_until, o.phase, o.attempt_count,"
                + " o.operation_id AS linked_operation FROM ma_session_worktree w LEFT JOIN ma_operation o"
                + " ON o.operation_kind = 'SESSION_WORKTREE' AND o.tenant_id = w.tenant_id AND o.operation_id = w.operation_id"
                + " WHERE (w.physical_id = ? OR (w.tenant_id = ? AND w.storage_id = ?)) AND w.state <> 'REMOVED' FOR UPDATE",
                (row, index) -> {
                    if (!tenant.equals(row.getString("tenant_id")) || !storage.equals(row.getString("storage_id"))
                            || !physical.equals(row.getString("physical_id")) || row.getString("linked_operation") == null) {
                        throw busy();
                    }
                    return JdbcSessionWorktreeStore.readRow(row, "");
                }, identity(physical), tenant, storage);
        var siblings = new HashSet<Path>();
        Path git = selected.resolve(".git");
        try {
            for (var row : sessions) {
                if (!"READY".equals(row.state()) || row.identityJson() == null
                        || !binding.getWorkspaceId().equals(row.workspaceId()) || !row.worktreeId().matches("[0-9a-f]{32}")) {
                    throw busy();
                }
                var plan = row.plan();
                Path directory = Path.of(plan.commonDirectory());
                if (plan.isSsh() || !tenant.equals(plan.tenantId()) || !storage.equals(plan.storageId())
                        || !row.workspaceId().equals(plan.workspaceId()) || binding.getWorkspaceGeneration() != plan.workspaceGeneration()
                        || !root.toString().equals(plan.root()) || !row.worktreeId().equals(plan.worktreeId())
                        || !(".qwen-managed-worktrees/" + row.worktreeId()).equals(plan.worktreeRoot())
                        || !directory.startsWith(root) || !directory.equals(directory.normalize())
                        || !directory.equals(root.resolve(plan.repositoryRelative()).normalize().resolve(".git"))
                        || !directory.equals(directory.toRealPath())) {
                    throw busy();
                }
                if (selected.equals(root.resolve(plan.worktreeRoot()))) {
                    git = directory;
                }
                String verified = worktrees.verify(plan, row.identityJson());
                if (common.equals(LocalStorageOwners.physicalKey(guard.identity(directory)))
                        && !siblings.add(Path.of(JSON.readTree(verified).required("gitdir").asText()))) {
                    throw busy();
                }
            }
            if (!git.startsWith(root) || !git.equals(git.toRealPath()) || !Files.isDirectory(git)
                    || !Files.notExists(git.resolve("commondir"), LinkOption.NOFOLLOW_LINKS)
                    || !common.equals(LocalStorageOwners.physicalKey(guard.identity(git)))) {
                throw busy();
            }
            Path entries = git.resolve("worktrees");
            if (!Files.notExists(entries, LinkOption.NOFOLLOW_LINKS)) {
                if (!entries.equals(entries.toRealPath())) {
                    throw busy();
                }
                try (var directories = Files.newDirectoryStream(entries)) {
                    for (Path entry : directories) {
                        if (!siblings.remove(entry)) {
                            throw busy();
                        }
                    }
                }
            }
        } catch (IOException error) {
            throw busy();
        }
        if (!siblings.isEmpty() || !checkout.equals(LocalStorageOwners.physicalKey(guard.identity(selected)))) {
            throw busy();
        }
    }
}
