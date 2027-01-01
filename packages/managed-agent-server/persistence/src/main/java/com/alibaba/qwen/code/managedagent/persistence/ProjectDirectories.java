package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorktreeOperations;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;

/** Maps a working directory inside a managed worktree to the repository directory that the worktree copies. */
final class ProjectDirectories {
    private static final Logger LOG = LoggerFactory.getLogger(ProjectDirectories.class);
    private static final ObjectMapper JSON = new ObjectMapper();

    private ProjectDirectories() {
    }

    /** The mapped directory; a directory outside a managed worktree, or in an unknown one, is answered as it is. */
    static String projectRelative(JdbcTemplate jdbc, String tenantId, String cwdRelative) {
        String[] segments = cwdRelative.split("/", 3);
        if (segments.length < 2) {
            return cwdRelative;
        }
        String repository = switch (segments[0]) {
            case SessionWorktreeOperations.CONTAINER -> sessionRepository(jdbc, tenantId, segments[1]);
            case ChildWorktreeOperations.CONTAINER -> first(jdbc.queryForList("SELECT repository_relative"
                    + " FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ? AND workspace_kind = 'CHILD_GIT'",
                    String.class, tenantId, segments[1]));
            default -> null;
        };
        if (repository == null) {
            return cwdRelative;
        }
        // A child worktree can copy a Session worktree, so the repository is mapped as well.
        return projectRelative(jdbc, tenantId, WorkspaceRelativePath.normalize(
                segments.length == 2 ? repository : repository + "/" + segments[2]));
    }

    private static String sessionRepository(JdbcTemplate jdbc, String tenantId, String worktreeId) {
        String plan = first(jdbc.queryForList("SELECT plan_json FROM ma_session_worktree"
                + " WHERE tenant_id = ? AND worktree_id = ?", String.class, tenantId, worktreeId));
        try {
            return plan == null ? null : JSON.readTree(plan).path("repositoryRelative").textValue();
        } catch (JsonProcessingException error) {
            LOG.warn("Could not map the Session worktree {} of tenant {}", worktreeId, tenantId, error);
            return null;
        }
    }

    private static String first(List<String> values) {
        return values.isEmpty() ? null : values.getFirst();
    }
}
