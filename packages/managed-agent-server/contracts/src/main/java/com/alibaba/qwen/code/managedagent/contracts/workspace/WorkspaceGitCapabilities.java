package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Descriptor;

import java.util.List;
import java.util.Set;
import java.util.function.Supplier;

public interface WorkspaceGitCapabilities {
    List<String> ALLOWED_OPERATION_ORDER = List.of("preview", "stage", "unstage", "commit", "refs",
            "createBranch", "switchBranch", "addRemote", "setRemote", "removeRemote");
    Set<String> ALLOWED_OPERATIONS = Set.copyOf(ALLOWED_OPERATION_ORDER);

    List<String> workspace(String tenant, String actor, String workspaceId, String cwd);

    List<String> session(String tenant, String actor, Descriptor worktree);

    static List<String> sanitize(List<String> operations) {
        if (operations == null || operations.isEmpty()) {
            return List.of();
        }
        return operations.stream().filter(op -> op != null && ALLOWED_OPERATIONS.contains(op)).distinct().toList();
    }

    static List<String> sanitize(Supplier<List<String>> lookup) {
        try {
            return sanitize(lookup.get());
        } catch (RuntimeException exception) {
            return List.of();
        }
    }

    static Descriptor project(WorkspaceGitCapabilities capabilities, String actor, SessionRecord session, Descriptor tree) {
        if (tree == null) {
            return null;
        }
        var clean = tree.withGitOperations(List.of());
        var binding = session.workspace();
        if (capabilities == null || actor == null || session.deletedAt() != null || !"ACTIVE".equals(session.status()) || binding == null
                || !"ready".equals(tree.state()) || !session.sessionId().equals(tree.sessionId())
                || !session.tenantId().equals(binding.getTenantId()) || !binding.getWorkspaceId().equals(tree.workspaceId())
                || !binding.getCwdRelative().equals(tree.cwdRelative())) {
            return clean;
        }
        return clean.withGitOperations(sanitize(() -> capabilities.session(session.tenantId(), actor, clean)).stream()
                .filter(operation -> !"switchBranch".equals(operation)).toList());
    }
}
