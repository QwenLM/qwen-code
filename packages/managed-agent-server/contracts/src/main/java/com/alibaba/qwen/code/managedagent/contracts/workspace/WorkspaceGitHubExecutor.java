package com.alibaba.qwen.code.managedagent.contracts.workspace;

import java.util.Map;

/** Executes read-only GitHub PR operations inside a verified Workspace via the shared Node worker. */
public interface WorkspaceGitHubExecutor {
    Map<String, Object> execute(String tenantId, String actorId,
            String sessionId, String workspaceId, String cwdRelative,
            Map<String, Object> githubRequest);
}
