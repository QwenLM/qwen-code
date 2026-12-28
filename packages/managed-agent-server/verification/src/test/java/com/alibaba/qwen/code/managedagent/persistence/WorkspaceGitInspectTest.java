package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WorkspaceGitInspectTest {
    private static final String BASE = "a".repeat(40);
    private static final String SNAPSHOT = "b".repeat(64);
    private final WorkspaceGitInspect changes = WorkspaceGitInspect.parse(Map.of("sessionId", "s", "operation", "changes"));

    @Test
    void rejectsClientAuthorityAndWrongOperationFields() {
        for (var request : List.<Map<String, Object>>of(Map.of("workspaceId", "w", "operation", "changes"),
                Map.of("sessionId", "s", "operation", "changes", "baseCommit", BASE),
                Map.of("sessionId", "s", "operation", "changes", "scopeVersion", SNAPSHOT),
                Map.of("sessionId", "s", "operation", "patch", "snapshot", SNAPSHOT, "scopeVersion", SNAPSHOT),
                Map.of("sessionId", "s", "operation", "changes", "workspaceId", "w"),
                Map.of("sessionId", "s", "operation", "changes", "snapshot", SNAPSHOT),
                Map.of("sessionId", "s", "operation", "patch"), Map.of("sessionId", "s", "operation", "refs"),
                Map.of("sessionId", "", "operation", "changes"), Map.of("sessionId", "x".repeat(129), "operation", "changes"),
                Map.of("sessionId", "bad id", "operation", "changes"),
                Map.of("sessionId", "s", "operation", "patch", "snapshot", "a".repeat(65536)))) {
            assertThatThrownBy(() -> WorkspaceGitInspect.parse(request)).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getStatus()).isEqualTo(400));
        }
        for (String version : new String[] {null, "", "a".repeat(63), "A".repeat(64), "a".repeat(65)}) {
            assertThatThrownBy(() -> changes.probe(BASE, version)).isInstanceOfSatisfying(ManagedAgentException.class,
                    error -> assertThat(error.getStatus()).isEqualTo(409));
        }
        assertThatThrownBy(() -> changes.probe("HEAD", SNAPSHOT)).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getStatus()).isEqualTo(409));
    }

    @Test
    void checksBothPathsAndBindsReplyToOperationVersionAndBase() {
        var data = data(List.of(Map.of("status", "R", "oldPath", "a", "path", "b"), Map.of("status", "binary", "path", "c")));
        assertThat(changes.result(BASE, reply("changes", data))).isEqualTo(Map.of("operation", "changes", "data", data));
        var renamed = data(List.of(Map.of("status", "R", "oldPath", "a", "path", "b"),
                Map.of("status", "R", "oldPath", "b", "path", "c"), Map.of("status", "A", "path", "a")));
        assertThat(changes.result(BASE, reply("changes", renamed))).containsEntry("data", renamed);
        unavailable(reply("changes", data(List.of(Map.of("status", "A", "path", "dup"), Map.of("status", "M", "path", "dup")))));
        for (var row : List.of(Map.of("status", "R", "path", "b"), Map.of("status", "D", "path", "../x"),
                Map.of("status", "M", "path", "a\u2028b"), Map.of("status", "R", "oldPath", "a\u2029b", "path", "b"),
                Map.of("status", "binary", "oldPath", ".git/config", "path", "b"), Map.of("status", "M", "path", "a", "debug", "x"),
                Map.of("status", "A", "oldPath", "old", "path", "b"),
                Map.of("status", "R", "oldPath", "a", "path", "b", "extra", "x"))) {
            unavailable(reply("changes", data(List.of(row))));
        }
        for (String head : List.of("0".repeat(40), "g".repeat(40), "c".repeat(64), "short")) {
            unavailable(reply("changes", Map.of("v", 1, "baseCommit", BASE, "head", head, "snapshot", SNAPSHOT, "files", List.of())));
        }
        unavailable(reply("changes", Map.of("v", 1, "baseCommit", "b".repeat(40), "head", BASE, "snapshot", SNAPSHOT, "files", List.of())));
        unavailable(reply("patch", data));
        unavailable(reply("changes", Map.of("v", 2)));
        unavailable(Map.of("qwenVersion", "test", "inspect", Map.of("protocolVersion", 1, "error", Map.of("code", "secret"))));
        for (var entry : Map.of("invalid_request", List.of(400, "invalid_request"),
                "workspace_git_unsupported", List.of(409, "workspace_git_unsupported"),
                "workspace_git_scope_invalid", List.of(409, "workspace_git_scope_invalid"),
                "workspace_git_conflict", List.of(409, "workspace_git_conflict"),
                "workspace_git_stale", List.of(409, "workspace_git_stale"),
                "workspace_git_too_large", List.of(409, "workspace_git_too_large")).entrySet()) {
            assertThatThrownBy(() -> changes.result(BASE, Map.of("qwenVersion", "test", "inspect",
                    Map.of("protocolVersion", 1, "error", Map.of("code", entry.getKey())))))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(entry.getValue().get(0));
                        assertThat(error.getCode()).isEqualTo(entry.getValue().get(1));
                    });
        }
    }

    @Test
    void patchIsBoundToSnapshotAndCannotBeTruncated() {
        var patch = WorkspaceGitInspect.parse(Map.of("operation", "patch", "sessionId", "s", "snapshot", SNAPSHOT));
        assertThat(patch.probe(BASE, "c".repeat(64))).isEqualTo(Map.of("protocolVersion", 1, "operation", "patch",
                "baseCommit", BASE, "scopeVersion", "c".repeat(64), "snapshot", SNAPSHOT));
        var data = Map.of("v", 1, "patch", "diff --git a/a b/a\n");
        assertThat(patch.result(BASE, reply("patch", data))).containsEntry("data", data);
        unavailable(patch, reply("patch", Map.of("v", 1, "patch", "partial", "truncated", true)));
        unavailable(patch, reply("patch", Map.of("v", 1, "patch", "   \n")));
        unavailable(patch, reply("patch", Map.of("v", 1, "patch", "diff\u0000")));
    }

    private void unavailable(Map<String, Object> result) {
        unavailable(changes, result);
    }

    private void unavailable(WorkspaceGitInspect subject, Map<String, Object> result) {
        assertThatThrownBy(() -> subject.result(BASE, result)).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(503);
            assertThat(error.getCode()).isEqualTo("workspace_git_unavailable");
            assertThat(error.getMessage()).isEqualTo("Session changes are unavailable.");
        });
    }

    private static Map<String, Object> data(List<?> files) {
        return Map.of("v", 1, "baseCommit", BASE, "head", "c".repeat(40), "snapshot", SNAPSHOT, "files", files);
    }

    private static Map<String, Object> reply(String operation, Map<?, ?> data) {
        return Map.of("qwenVersion", "test", "inspect", Map.of("protocolVersion", 1, "operation", operation, "data", data));
    }
}
