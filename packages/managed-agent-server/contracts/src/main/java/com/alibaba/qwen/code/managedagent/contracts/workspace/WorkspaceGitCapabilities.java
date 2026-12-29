package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Descriptor;

import java.util.List;

public interface WorkspaceGitCapabilities {
    List<String> workspace(String tenant, String actor, String workspaceId, String cwd);

    List<String> session(String tenant, String actor, Descriptor worktree);

    static Descriptor project(WorkspaceGitCapabilities capabilities, String actor, SessionRecord session, Descriptor tree) {
        if (tree == null) {
            return null;
        }
        var clean = tree.withGitOperations(List.of());
        var binding = session.workspace();
        if (capabilities == null || actor == null || session.deletedAt() != null || binding == null
                || !"ready".equals(tree.state()) || !session.sessionId().equals(tree.sessionId())
                || !session.tenantId().equals(binding.getTenantId()) || !binding.getWorkspaceId().equals(tree.workspaceId())
                || !binding.getCwdRelative().equals(tree.cwdRelative())) {
            return clean;
        }
        return clean.withGitOperations(capabilities.session(session.tenantId(), actor, clean));
    }
}
