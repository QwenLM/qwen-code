package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WorkspaceGitProtocolTest {
    @Test
    void rejectsUnknownFieldsAndUnsafePaths() {
        for (var query : List.<Map<String, Object>>of(Map.of(), Map.of("operation", "status", "auth", "x"),
                Map.of("operation", "log", "limit", 201), Map.of("operation", "log", "skip", "1"),
                Map.of("operation", "diff", "path", "a"), Map.of("operation", "log", "limit", 1.5))) {
            assertThatThrownBy(() -> WorkspaceGitProtocol.request(query)).isInstanceOfSatisfying(ManagedAgentException.class,
                    e -> assertThat(e.getCode()).isEqualTo("invalid_request"));
        }
        for (String path : List.of("", "a/..", "C:a", "/a", "a//b", "a\\b", "a\0b", ".git/index", ".qwen-managed-worktrees/x")) {
            assertThatThrownBy(() -> WorkspaceGitProtocol.request(Map.of("operation", "diffFile", "path", path)))
                    .isInstanceOf(ManagedAgentException.class);
        }
    }

    @Test
    void validatesClosedResponsesAndRedactsWorkerErrors() {
        var query = WorkspaceGitProtocol.request(Map.of("operation", "status"));
        var data = Map.of("v", 2, "branch", "main", "hasHead", true, "detached", false, "staged", 0,
                "unstaged", 1, "untracked", 2, "conflicted", 0);
        var body = Map.of("protocolVersion", 1, "operation", "status", "data", data);
        assertThat(WorkspaceGitProtocol.result(query, Map.of("qwenVersion", "test", "git", body)))
                .isEqualTo(Map.of("operation", "status", "data", data));
        for (Object bad : List.of(Map.of("protocolVersion", "1", "operation", "status", "data", data),
                Map.of("protocolVersion", 1, "operation", "diff", "data", data),
                Map.of("protocolVersion", 1, "operation", "status", "data", Map.of("v", 2, "workspaceCwd", "/secret")),
                Map.of("protocolVersion", 1, "error", Map.of("code", "/secret")),
                Map.of("protocolVersion", 1, "error", Map.of("code", "invalid_request", "message", "/secret")))) {
            assertThatThrownBy(() -> WorkspaceGitProtocol.result(query, Map.of("qwenVersion", "test", "git", bad)))
                    .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getCode()).isEqualTo("workspace_git_unavailable"))
                    .hasMessageNotContaining("secret");
        }
    }
}
