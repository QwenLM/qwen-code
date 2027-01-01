package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract.ContractViolationException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceRecoveryProtocol;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceRecoveryProtocol.RecoveryFailure;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Scope;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.Objects;
import java.util.function.BiPredicate;

public final class WorkspaceGitAccess {
    private static final Logger LOG = LoggerFactory.getLogger(WorkspaceGitAccess.class);

    public record Target(ContextBinding binding, Path root, String physicalId, String commonId,
            String worktreeId, String target) { }

    private final WorkspaceFileStore files;
    private final JdbcManagedWorkspaceRegistry registry;
    private final WorkspaceStorageGuard guard;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final BiPredicate<ContextBinding, String> exclusiveWriters;

    public WorkspaceGitAccess(WorkspaceFileStore files, JdbcManagedWorkspaceRegistry registry,
            WorkspaceStorageGuard guard, JdbcTemplate jdbc, PlatformTransactionManager manager,
            BiPredicate<ContextBinding, String> exclusiveWriters) {
        this.files = files;
        this.registry = registry;
        this.guard = guard;
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        transaction.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        this.exclusiveWriters = Objects.requireNonNull(exclusiveWriters);
    }

    public Target resolve(String tenant, String actor, Locator locator, String operation) {
        return resolve(tenant, actor, locator, operation, null);
    }

    private record Held(String operationId, long generation, String executionId) { }

    public void recheckHeld(String tenant, String actor, Locator locator, String operation, String target,
            String operationId, long generation, String executionId) {
        if (generation <= 0 || operationId == null || !operationId.matches("[0-9a-f]{32}")
                || executionId == null || !executionId.matches("[0-9a-f]{32}")
                || !resolve(tenant, actor, locator, operation, new Held(operationId, generation, executionId)).target().equals(target)) {
            throw WorkspaceGitProtocol.invalidScope();
        }
    }

    private Target resolve(String tenant, String actor, Locator locator, String operation, Held held) {
        if (locator == null || StringUtils.isAnyBlank(tenant, actor, operation)) {
            throw WorkspaceGitProtocol.invalid();
        }
        String family = switch (operation) {
            case "preview", "stage", "unstage", "commit" -> "preview";
            case "refs", "createBranch", "switchBranch", "addRemote", "setRemote", "removeRemote" -> "refs";
            default -> throw WorkspaceGitProtocol.invalid();
        };
        WorkspaceStorageKindGuard.requireFreshTransaction();
        try {
            return transaction.execute(status -> {
                // Pin the session before reading its binding, ahead of the workspace and storage locks.
                if (locator.sessionId() != null && !registry.isSessionOwner(tenant, actor, locator.sessionId(), true)) {
                    throw new ManagedAgentException(404, "session_not_found", "Session not found.");
                }
                Scope scope = files.resolveScope(tenant, actor, locator, false, false);
                ContextBinding binding = scope.binding();
                if (!"LOCAL".equals(scope.kind()) || scope.mountRevision() == null || scope.mountRevision() <= 0
                        || !binding.getStorageId().matches("created-[0-9a-f]{64}") || registry.isExternal(binding)) {
                    throw WorkspaceGitProtocol.unsupported();
                }
                // Only ROOT OWNER grants cover both the checkout and the common repository.
                var owner = registry.resolveOwnedDirectory(tenant, actor, binding.getWorkspaceId(), ".").binding();
                if (owner.getWorkspaceGeneration() != binding.getWorkspaceGeneration()
                        || !owner.getStorageId().equals(binding.getStorageId())
                        || !owner.getContextConfigRef().equals(binding.getContextConfigRef())) {
                    throw WorkspaceGitProtocol.invalidScope();
                }
                Path storage = held == null ? guard.verifiedRoot(binding) : guard.verifiedRootForRead(binding);
                String physical = LocalStorageOwners.physicalKey(guard.identity(storage));
                requireCreated(scope, storage, physical);
                if (!exclusiveWriters.test(binding, physical)) {
                    throw WorkspaceGitProtocol.unsupported();
                }
                try {
                    Target current = checkout(actor, locator, operation, family, scope, storage, physical);
                    if (held != null) {
                        requireHeld(current, held);
                    }
                    if (scope.sessionFileScope() != null && jdbc.queryForList("SELECT 1 FROM ma_session_worktree"
                            + " WHERE tenant_id = ? AND session_id = ? AND storage_id = ? AND physical_id = ?"
                            + " AND state = 'READY' AND identity_json IS NOT NULL AND revision = ? FOR UPDATE", Integer.class,
                            binding.getTenantId(), locator.sessionId(), binding.getStorageId(), physical,
                            scope.sessionFileScope().get("worktreeRevision")).size() != 1) {
                        throw WorkspaceGitProtocol.invalidScope();
                    }
                    return current;
                } catch (IOException | UncheckedIOException error) {
                    LOG.warn("Git checkout verification failed for {}/{}", binding.getStorageId(),
                            binding.getCwdRelative(), error);
                    throw WorkspaceExecutionStore.unavailableTransient(error);
                } catch (IllegalArgumentException error) {
                    throw invalidScope(error);
                }
            });
        } catch (RuntimeBrokerException | RecoveryFailure | ContractViolationException error) {
            if (error instanceof RuntimeBrokerException broker) {
                if (broker.isRetryable() || transientCause(broker)) {
                    throw broker.isRetryable() ? broker : WorkspaceExecutionStore.unavailableTransient(broker);
                }
            }
            throw invalidScope(error);
        }
    }

    private static boolean transientCause(Throwable error) {
        for (Throwable current = error.getCause(); current != null && current != current.getCause();
                current = current.getCause()) {
            if (current instanceof IOException || current instanceof UncheckedIOException) {
                return true;
            }
        }
        return false;
    }

    private static ManagedAgentException invalidScope(Throwable cause) {
        return new ManagedAgentException(409, "workspace_git_scope_invalid", "Git checkout is no longer valid.", cause);
    }

    public void recheck(String tenant, String actor, Locator locator, String operation, String target) {
        if (!resolve(tenant, actor, locator, operation).target().equals(target)) {
            throw WorkspaceGitProtocol.invalidScope();
        }
    }

    private void requireHeld(Target current, Held held) {
        ContextBinding binding = current.binding();
        String holder = StorageOwnerMembership.gitHolder(ManagedSchemaKeys.key(binding.getContextDigest(),
                current.physicalId(), current.commonId(), current.worktreeId(), held.operationId(),
                Long.toString(held.generation()), held.executionId()));
        if (jdbc.queryForList("SELECT 1 FROM ma_storage_owner WHERE physical_id = ? AND tenant_id = ? AND storage_id = ?"
                + " AND holder_id = ? AND maintenance_id = ? AND maintenance_generation = ?"
                + " AND storage_kind = 'LOCAL' AND mount_state = 'READY' AND mount_operation_id IS NULL"
                + " AND member_count = 0 AND binding_id IS NULL AND runtime_generation IS NULL AND runtime_session_id IS NULL FOR UPDATE",
                Integer.class, ManagedSchemaKeys.identity(current.physicalId()), binding.getTenantId(), binding.getStorageId(),
                ManagedSchemaKeys.identity(holder), held.operationId(), held.generation()).size() != 1) {
            throw WorkspaceGitProtocol.invalidScope();
        }
    }

    private void requireCreated(Scope scope, Path root, String physical) {
        ContextBinding binding = scope.binding();
        String tenant = binding.getTenantId();
        String storage = binding.getStorageId();
        String key = storage.substring("created-".length());
        if (!("workspace-" + key).equals(binding.getWorkspaceId()) || !root.equals(guard.createdStorageRoot(tenant, storage))) {
            throw WorkspaceGitProtocol.invalidScope();
        }
        var receipts = jdbc.queryForList("SELECT result_json FROM ma_request_receipt WHERE tenant_id = ? AND receipt_key = ?"
                + " AND namespace = 'WORKSPACE_CREATE' AND state = 'COMPLETED'", String.class, tenant, key);
        if (receipts.size() != 1) {
            throw WorkspaceGitProtocol.invalidScope();
        }
        var details = WorkspaceCreationRoots.details(receipts.getFirst(), key);
        var alias = LocalStorageOwners.alias(jdbc, tenant, storage, false);
        if (details.localRoot() != null || details.sourceWorkspaceId() != null || !storage.equals(details.storageId())
                || alias == null || !physical.equals(alias.get("physical_id")) || !"REGISTERED".equals(alias.get("registration_state"))
                || !(alias.get("registration_revision") instanceof Number revision) || revision.longValue() <= 0
                || !(alias.get("registration_json") instanceof String json)) {
            throw WorkspaceGitProtocol.invalidScope();
        }
        var registration = WorkspaceRecoveryProtocol.parse(json);
        if (registration.size() != 2 || WorkspaceRecoveryProtocol.positive(registration, "schemaVersion") != 1
                || !details.registrationId().equals(WorkspaceRecoveryProtocol.uuid(registration, "operationId"))) {
            throw WorkspaceGitProtocol.invalidScope();
        }
        // Restoring the original mount advances its revision and replaces the last completed operation.
        var completed = jdbc.queryForList("SELECT mount_completed_operation_id FROM ma_storage_owner"
                + " WHERE physical_id = ? AND tenant_id = ? AND storage_id = ? AND mount_revision = ?"
                + " AND (SELECT COUNT(*) FROM ma_storage WHERE physical_id = ?) = 1"
                + " AND (SELECT COUNT(*) FROM ma_workspace WHERE tenant_id = ? AND storage_id = ?"
                + " AND (workspace_kind <> 'CHILD_GIT' OR child_state IS NULL OR child_state <> 'discarded')) = 1",
                String.class, physical, tenant, storage, scope.mountRevision(), physical, tenant, storage);
        if (completed.size() != 1 || !WorkspaceStorageGuard.validId(completed.getFirst())
                || scope.mountRevision() == 1 && !details.registrationId().equals(completed.getFirst())) {
            throw WorkspaceGitProtocol.invalidScope();
        }
    }

    private Target checkout(String actor, Locator locator, String operation, String family, Scope scope,
            Path storage, String physical) throws IOException {
        if ("switchBranch".equals(operation) && locator.sessionId() != null) {
            throw WorkspaceGitProtocol.invalidScope();
        }
        ContextBinding binding = scope.binding();
        String cwd = binding.getCwdRelative();
        Path root = storage.resolve(cwd).normalize();
        Path repository = root;
        String id = "";
        String revision = "";
        if (scope.sessionFileScope() != null) {
            var row = JdbcSessionWorktreeStore.find(jdbc, binding.getTenantId(), locator.sessionId());
            if (row == null || !"READY".equals(row.state()) || row.identityJson() == null
                    || !actor.equals(row.actor()) || row.plan().isSsh()
                    || !row.workspaceId().equals(binding.getWorkspaceId()) || !row.worktreeId().equals(scope.sessionFileScope().get("worktreeId"))
                    || !Long.valueOf(row.revision()).equals(scope.sessionFileScope().get("worktreeRevision"))
                    || "switchBranch".equals(operation)) {
                throw WorkspaceGitProtocol.invalidScope();
            }
            var plan = row.plan();
            id = row.worktreeId();
            revision = Long.toString(row.revision());
            repository = storage.resolve(plan.repositoryRelative()).normalize();
            if (!id.matches("[0-9a-f]{32}") || !id.equals(plan.worktreeId()) || !storage.toString().equals(plan.root())
                    || !binding.getTenantId().equals(plan.tenantId()) || !binding.getWorkspaceId().equals(plan.workspaceId())
                    || !binding.getStorageId().equals(plan.storageId()) || binding.getWorkspaceGeneration() != plan.workspaceGeneration()
                    || !binding.getContextConfigRef().equals(plan.contextConfigRef()) || !cwd.equals(plan.cwdRelative())
                    || !cwd.equals(".qwen-managed-worktrees/" + id) || !cwd.equals(plan.worktreeRoot())
                    || !repository.resolve(".git").toString().equals(plan.commonDirectory())
                    || !WorkspaceGitProtocol.path(plan.repositoryRelative())) {
                throw WorkspaceGitProtocol.invalidScope();
            }
        } else if (!".".equals(cwd) && !WorkspaceGitProtocol.path(cwd)) {
            throw WorkspaceGitProtocol.invalidScope();
        }
        for (Path parent = repository; !parent.equals(storage);) {
            parent = parent.getParent();
            if (parent == null || !parent.startsWith(storage) || !Files.notExists(parent.resolve(".git"), LinkOption.NOFOLLOW_LINKS)) {
                throw WorkspaceGitProtocol.invalidScope();
            }
        }
        Path common = repository.resolve(".git");
        if (!common.equals(common.toRealPath()) || !Files.isDirectory(common.resolve("objects"), LinkOption.NOFOLLOW_LINKS)
                || !Files.isDirectory(common.resolve("refs"), LinkOption.NOFOLLOW_LINKS)
                || !Files.isRegularFile(common.resolve("HEAD"), LinkOption.NOFOLLOW_LINKS)
                || !Files.notExists(common.resolve("commondir"), LinkOption.NOFOLLOW_LINKS)
                || !Files.notExists(common.resolve("objects/info/alternates"), LinkOption.NOFOLLOW_LINKS)) {
            throw WorkspaceGitProtocol.invalidScope();
        }
        checkTree(root, false);
        if (!repository.equals(root)) {
            checkTree(common, true);
        }
        String commonId = LocalStorageOwners.physicalKey(guard.identity(common));
        String checkoutId = root.equals(storage) ? physical : LocalStorageOwners.physicalKey(guard.identity(root));
        String target = DigestUtils.sha256Hex(String.join("\0", "workspace-git/1", scope.revision(), binding.getContextDigest(),
                family, physical, commonId, checkoutId, id, revision));
        return new Target(binding, root, physical, commonId, checkoutId, target);
    }

    private static void checkTree(Path root, boolean metadata) throws IOException {
        try (var paths = Files.walk(root, 128)) {
            var iterator = paths.iterator();
            int remaining = 100000;
            while (iterator.hasNext()) {
                Path path = iterator.next();
                if (--remaining < 0 || Files.isSymbolicLink(path) || path.getNameCount() - root.getNameCount() >= 128
                        || ".git".equalsIgnoreCase(path.getFileName().toString()) && !path.equals(root.resolve(".git")) && !path.equals(root)
                        || (metadata || path.startsWith(root.resolve(".git"))) && Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)
                        && !Integer.valueOf(1).equals(Files.getAttribute(path, "unix:nlink", LinkOption.NOFOLLOW_LINKS))) {
                    throw WorkspaceGitProtocol.invalidScope();
                }
            }
        }
    }
}
