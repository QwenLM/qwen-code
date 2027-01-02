package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.api.WorkspaceGitCommands;
import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration.JobCommands;
import com.alibaba.qwen.code.managedagent.config.ManagedWorkspaceGitConfiguration.Supervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitCapabilities;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitAccess;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitFence;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitJournal;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitLocalRunner;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitMutations.Runner;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Descriptor;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.List;
import java.util.Map;
import java.util.function.BiPredicate;
import java.util.function.Function;

final class WorkspaceGitService implements WorkspaceGitCommands, WorkspaceGitCapabilities {
    static final List<String> OPERATIONS = WorkspaceGitCapabilities.ALLOWED_OPERATION_ORDER;
    private final JobCommands jobs;
    private final Function<BiPredicate<ContextBinding, String>, WorkspaceGitAccess> access;
    private final WorkspaceGitFence fence;
    private final WorkspaceGitJournal journal;
    private final Runner runner;
    private final Supervisor supervisor;

    WorkspaceGitService(JobCommands jobs, Function<BiPredicate<ContextBinding, String>, WorkspaceGitAccess> access,
            WorkspaceGitFence fence, WorkspaceGitJournal journal, Runner runner, Supervisor supervisor) {
        this.jobs = jobs;
        this.access = access;
        this.fence = fence;
        this.journal = journal;
        this.runner = runner;
        this.supervisor = supervisor;
    }

    @Override
    public List<String> workspace(String tenant, String actor, String workspaceId, String cwd) {
        if (runner == null) {
            return List.of();
        }
        try {
            Locator locator = new Locator(null, workspaceId, cwd);
            var target = access.apply(supervisor::exclusive).resolve(tenant, actor, locator, "preview");
            var binding = target.binding();
            if (!binding.getWorkspaceId().equals(workspaceId) || !binding.getCwdRelative().equals(cwd)) {
                return List.of();
            }
            var allowed = OPERATIONS.stream().filter(operation -> authorized(binding, target.physicalId(),
                    actor, locator, operation)).toList();
            return allowed.contains("preview") ? allowed : List.of();
        } catch (RuntimeException unavailable) {
            return List.of();
        }
    }

    private boolean authorized(ContextBinding binding, String physical, String actor, Locator locator, String operation) {
        // Only created LOCAL roots are eligible, and their default cwd is the storage root.
        if ("switchBranch".equals(operation) && !".".equals(binding.getCwdRelative())) {
            return false;
        }
        boolean write = WorkspaceGitLocalRunner.usesRefs(operation);
        if (write || "refs".equals(operation)) {
            if (locator.sessionId() != null || supervisor.authorizedIndexVersion(binding, physical, actor, locator, "refs") != 1) {
                return false;
            }
            if (!write) {
                return true;
            }
        }
        return supervisor.authorizedIndexVersion(binding, physical, actor, locator, operation) == 1;
    }

    @Override
    public List<String> session(String tenant, String actor, Descriptor worktree) {
        // The private LOCAL provider cannot isolate linked worktrees.
        return List.of();
    }

    @Override
    public Map<String, Object> handle(String tenant, String actor, Map<String, Object> request) {
        if (jobs != null && request.get("operation") instanceof String op && op.startsWith("clone")) {
            return jobs.handle(tenant, actor, request);
        }
        if (runner == null || request.containsKey("sessionId")
                || !(request.get("operation") instanceof String operation) || !OPERATIONS.contains(operation)) {
            throw new ManagedAgentException(409, "workspace_git_unsupported", "Workspace Git operation is not supported.");
        }
        final Locator locator;
        try {
            locator = new Locator(null, (String) request.get("workspaceId"), (String) request.get("cwdRelative"));
        } catch (RuntimeException invalid) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid Workspace Git request.");
        }
        var scoped = access.apply((binding, physical) -> supervisor.exclusive(binding, physical)
                && supervisor.authorizedIndexVersion(binding, physical, actor, locator, "preview") == 1
                && ("preview".equals(operation)
                        || authorized(binding, physical, actor, locator, operation)));
        return new WorkspaceGitMutations(scoped, fence, journal, runner).handle(tenant, actor, request);
    }
}
