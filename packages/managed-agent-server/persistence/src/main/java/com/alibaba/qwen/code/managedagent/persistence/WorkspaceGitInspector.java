package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.Map;
import java.util.Objects;

@Component
public class WorkspaceGitInspector {
    private final WorkspaceFileStore store;

    public WorkspaceGitInspector(WorkspaceFileStore store) {
        this.store = store;
    }

    public Map<String, Object> inspect(String tenant, String actor, Map<String, Object> query) {
        var inspect = WorkspaceGitInspect.parse(query);
        var locator = new WorkspaceFileStore.Locator(inspect.sessionId(), null, null);
        if (!store.reads.tryAcquire()) {
            throw new ManagedAgentException(503, "workspace_files_busy", "Workspace file access is busy; try again.");
        }
        try {
            var before = inspectTarget(tenant, actor, locator);
            var request = store.localProbe(before.root(), before.scope().binding(), before.scope().sessionFileScope());
            request.put("inspect", inspect.probe(before.baseCommit(), before.scopeVersion()));
            var broker = store.properties.getRuntimeBroker();
            var result = store.localFiles.readGit(broker.getNodeExecutable(), broker.getWorkerEntry(), request);
            if (!before.equals(inspectTarget(tenant, actor, locator))) {
                throw WorkspaceGitProtocol.invalidScope();
            }
            return inspect.result(before.baseCommit(), result);
        } catch (RuntimeBrokerException failure) {
            if (failure.getStatusCode() == 400 && "invalid_request".equals(failure.getCode())) {
                throw WorkspaceGitProtocol.invalid();
            }
            throw "workspace_files_unsupported".equals(failure.getCode())
                    ? WorkspaceGitProtocol.unsupported() : WorkspaceGitInspect.unavailable();
        } catch (ManagedAgentException failure) {
            throw WorkspaceFileStore.gitScopeFailure(failure);
        } finally {
            store.reads.release();
        }
    }

    Map<String, Object> discoverCapabilities(String tenant, String actor, WorkspaceFileStore.Locator locator) {
        var before = store.gitScope(tenant, actor, locator);
        // Discovery skips the worker's directory check. Only the verified worktree prefix is exempt.
        String cwd = before.binding().getCwdRelative();
        if (before.sessionFileScope() != null) {
            String prefix = ".qwen-managed-worktrees/" + before.sessionFileScope().get("worktreeId");
            cwd = cwd.equals(prefix) ? "." : cwd.substring(prefix.length() + 1);
        }
        if (!".".equals(cwd) && !WorkspaceFileStore.validPath(cwd)) {
            throw WorkspaceGitProtocol.invalidScope();
        }
        if (!store.reads.tryAcquire()) {
            throw new ManagedAgentException(503, "workspace_files_busy", "Workspace file access is busy; try again.");
        }
        try {
            Map<String, Object> result;
            boolean inspect = false;
            if ("SSH_LOCAL".equals(before.kind())) {
                store.verifySshGitWorktree(tenant, actor, locator, before);
                result = store.ssh.git(before.binding(), before.sessionFileScope(), Map.of("protocolVersion", 1, "operation", "capabilities"));
            } else if ("LOCAL".equals(before.kind())) {
                var root = store.guard.fileRoot(before.binding());
                var broker = store.properties.getRuntimeBroker();
                var support = store.localFiles.gitSupport(broker.getNodeExecutable(), broker.getWorkerEntry());
                if (support == null) {
                    throw WorkspaceGitProtocol.unsupported();
                }
                inspect = support == LocalWorkspaceFiles.GitSupport.READ_AND_INSPECT && before.sessionFileScope() != null;
                result = Map.of("workspaceGit", 1);
                if (!root.equals(store.fileRootAfter(before.binding()))) {
                    throw WorkspaceFileStore.changed();
                }
            } else {
                throw WorkspaceGitProtocol.unsupported();
            }
            var target = inspect ? inspectTarget(tenant, actor, locator) : null;
            var after = target == null ? store.gitScope(tenant, actor, locator) : target.scope();
            if (!before.equals(after)) {
                throw WorkspaceFileStore.changed();
            }
            if ("SSH_LOCAL".equals(after.kind())) {
                store.verifySshGitWorktree(tenant, actor, locator, after);
            }
            return WorkspaceGitProtocol.capabilities(locator, after, result, target != null && WorkspaceGitInspect.oid(target.baseCommit()));
        } catch (ManagedAgentException failure) {
            throw WorkspaceFileStore.gitScopeFailure(failure);
        } catch (RuntimeBrokerException failure) {
            if (failure.getStatusCode() == 400 && "invalid_request".equals(failure.getCode())) {
                throw WorkspaceGitProtocol.invalid();
            }
            throw "workspace_files_unsupported".equals(failure.getCode())
                    ? WorkspaceGitProtocol.unsupported() : WorkspaceGitProtocol.unavailable();
        } catch (IllegalArgumentException failure) {
            throw WorkspaceGitProtocol.invalid();
        } finally {
            store.reads.release();
        }
    }

    private record InspectTarget(WorkspaceFileStore.Scope scope, Map<String, String> root, String baseCommit, String identity) {
        private static final RequestDigests DIGESTS = new RequestDigests();

        String scopeVersion() {
            return DIGESTS.digest(List.of("workspace-git-inspect-v1", scope.sessionFileScope(), root, identity))
                    .substring("sha256:".length());
        }
    }

    private InspectTarget inspectTarget(String tenant, String actor, WorkspaceFileStore.Locator locator) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        return Objects.requireNonNull(store.readTransaction.execute(status -> {
            var scope = store.resolveScope(tenant, actor, locator, false, true);
            if (!"LOCAL".equals(scope.kind()) || scope.sessionFileScope() == null) {
                throw WorkspaceGitProtocol.unsupported();
            }
            var binding = scope.binding();
            var row = JdbcSessionWorktreeStore.find(store.jdbc, tenant, locator.sessionId());
            if (row == null || !"READY".equals(row.state()) || row.identityJson() == null
                    || !binding.getWorkspaceId().equals(row.workspaceId())
                    || !row.worktreeId().equals(scope.sessionFileScope().get("worktreeId"))
                    || !Long.valueOf(row.revision()).equals(scope.sessionFileScope().get("worktreeRevision"))) {
                throw WorkspaceGitProtocol.invalidScope();
            }
            var plan = row.plan();
            var root = store.guard.fileRootForRead(binding);
            if (plan.isSsh() || !tenant.equals(plan.tenantId()) || !row.workspaceId().equals(plan.workspaceId())
                    || !binding.getStorageId().equals(plan.storageId()) || binding.getWorkspaceGeneration() != plan.workspaceGeneration()
                    || !row.worktreeId().equals(plan.worktreeId()) || !root.get("root").equals(plan.root())
                    || !(".qwen-managed-worktrees/" + row.worktreeId()).equals(plan.worktreeRoot())) {
                throw WorkspaceGitProtocol.invalidScope();
            }
            return new InspectTarget(scope, root, plan.baseCommit(), row.identityJson());
        }));
    }
}
