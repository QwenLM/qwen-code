package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.HashMap;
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
        assertThat(WorkspaceGitProtocol.request(Map.of("operation", "diffFile", "path", "ſ:a")))
                .containsEntry("path", "ſ:a");
        assertThat(WorkspaceGitProtocol.request(Map.of("operation", "diffFile", "path", "K:a")))
                .containsEntry("path", "K:a");
        String longest = "d/".repeat(511) + "ok";
        assertThat(WorkspaceGitProtocol.request(Map.of("operation", "diffFile", "path", longest)))
                .containsEntry("path", longest);
        String s = "a".repeat(127);
        String astralPath = (s + "/").repeat(7) + "a".repeat(126) + "😀";
        assertThat(astralPath.length()).isEqualTo(1024);
        assertThat(WorkspaceGitProtocol.indexPath(astralPath + "x")).isTrue();
        assertThat(WorkspaceGitProtocol.request(Map.of("operation", "diffFile", "path", astralPath)))
                .containsEntry("path", astralPath);
        assertThatThrownBy(() -> WorkspaceGitProtocol.request(Map.of("operation", "diffFile", "path", astralPath + "x")))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getCode()).isEqualTo("invalid_request"));
        for (String path : List.of("", "a/..", "C:a", "s:a", "/a", "a//b", "a\\b", "a\0b", ".git/index",
                ".qwen-managed-worktrees/x", "\uD800.txt", "\uDC00.txt", "a\nb", "a\u0085b", longest + "x")) {
            assertThatThrownBy(() -> WorkspaceGitProtocol.request(Map.of("operation", "diffFile", "path", path)))
                    .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getCode()).isEqualTo("invalid_request"));
        }
    }

    @Test
    void diffRejectsUnqueryableCurrentAndPreviousPaths() {
        var query = WorkspaceGitProtocol.request(Map.of("operation", "diff"));
        var file = new HashMap<String, Object>(Map.of("path", "new.txt", "oldPath", "old.txt",
                "isBinary", false, "isUntracked", false, "isDeleted", false, "truncated", false));
        var data = Map.of("v", 1, "available", true, "filesCount", 1, "linesAdded", 0,
                "linesRemoved", 0, "hiddenCount", 0, "files", List.of(file));
        var reply = Map.<String, Object>of("qwenVersion", "test", "git",
                Map.of("protocolVersion", 1, "operation", "diff", "data", data));
        String longest = "d/".repeat(511) + "📄";
        for (String key : List.of("path", "oldPath")) {
            file.put(key, longest);
            assertThat(WorkspaceGitProtocol.result(query, reply)).containsEntry("operation", "diff");
            for (String invalid : List.of("a\nb", "a\u0085b", longest + "x")) {
                file.put(key, invalid);
                assertThatThrownBy(() -> WorkspaceGitProtocol.result(query, reply))
                        .as(key).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus()).isEqualTo(502);
                            assertThat(error.getCode()).isEqualTo("workspace_git_unavailable");
                        });
            }
            file.put(key, "valid.txt");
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

    @Test
    void enforcesStatusRequiredFieldsAndNonRepositoryMapping() {
        var valid = new HashMap<String, Object>(Map.of("v", 2, "branch", "main", "hasHead", true,
                "detached", false, "staged", 0, "unstaged", 1, "untracked", 2, "conflicted", 0));
        var query = WorkspaceGitProtocol.request(Map.of("operation", "status"));
        var invalid = new ArrayList<Map<String, Object>>();
        var v1 = new HashMap<>(valid);
        v1.put("v", 1);
        invalid.add(v1);
        for (String required : List.of("branch", "detached", "hasHead", "staged", "unstaged", "untracked", "conflicted")) {
            var missing = new HashMap<>(valid);
            missing.remove(required);
            invalid.add(missing);
        }
        var extra = new HashMap<>(valid);
        extra.put("extra", true);
        invalid.add(extra);
        var badDetached = new HashMap<>(valid);
        badDetached.put("detached", true);
        badDetached.put("branch", "main");
        invalid.add(badDetached);
        for (Map<String, Object> data : invalid) {
            assertThatThrownBy(() -> WorkspaceGitProtocol.result(query,
                    Map.of("qwenVersion", "t", "git", Map.of("protocolVersion", 1, "operation", "status", "data", data))))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            e -> assertThat(e.getCode()).isEqualTo("workspace_git_unavailable"));
        }
        var detachedOk = new HashMap<>(valid);
        detachedOk.put("detached", true);
        detachedOk.put("branch", "a1b2c3d4");
        assertThat(WorkspaceGitProtocol.result(query,
                Map.of("qwenVersion", "t", "git", Map.of("protocolVersion", 1, "operation", "status", "data", detachedOk))))
                .containsEntry("operation", "status");

        for (String op : List.of("status", "diff", "diffFile", "log")) {
            var opQuery = WorkspaceGitProtocol.request(op.equals("diffFile")
                    ? Map.of("operation", op, "path", "a.txt") : Map.of("operation", op));
            assertThatThrownBy(() -> WorkspaceGitProtocol.result(opQuery,
                    Map.of("qwenVersion", "t", "git", Map.of("protocolVersion", 1, "error",
                            Map.of("code", "workspace_git_not_repository")))))
                    .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                        assertThat(e.getStatus()).isEqualTo(409);
                        assertThat(e.getCode()).isEqualTo("workspace_git_not_repository");
                    });
        }
        var diffQuery = WorkspaceGitProtocol.request(Map.of("operation", "diff"));
        var renameFile = Map.of("path", "new.txt", "oldPath", "old.txt", "added", 0, "removed", 0,
                "isBinary", false, "isUntracked", false, "isDeleted", false, "truncated", false);
        var diffData = Map.of("v", 1, "available", true, "filesCount", 1, "linesAdded", 0,
                "linesRemoved", 0, "hiddenCount", 0, "files", List.of(renameFile));
        assertThat(WorkspaceGitProtocol.result(diffQuery,
                Map.of("qwenVersion", "t", "git", Map.of("protocolVersion", 1, "operation", "diff", "data", diffData))))
                .containsEntry("operation", "diff");
        var hunkQuery = WorkspaceGitProtocol.request(Map.of("operation", "diffFile", "path", "new.txt"));
        var unavailableHunks = Map.of("v", 1, "available", false, "path", "new.txt", "hunks", List.of());
        assertThat(WorkspaceGitProtocol.result(hunkQuery,
                Map.of("qwenVersion", "t", "git", Map.of("protocolVersion", 1, "operation", "diffFile", "data", unavailableHunks))))
                .containsEntry("operation", "diffFile");
    }
}
