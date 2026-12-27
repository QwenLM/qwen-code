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
        for (var row : List.of(Map.of("status", "R", "path", "b"), Map.of("status", "D", "path", "../x"),
                Map.of("status", "M", "path", "a\u2028b"), Map.of("status", "R", "oldPath", "a\u2029b", "path", "b"),
                Map.of("status", "binary", "oldPath", ".git/config", "path", "b"), Map.of("status", "M", "path", "a", "debug", "x"))) {
            unavailable(reply("changes", data(List.of(row))));
        }
        unavailable(reply("changes", Map.of("v", 1, "baseCommit", "b".repeat(40), "head", BASE, "snapshot", SNAPSHOT, "files", List.of())));
        unavailable(reply("patch", data));
        unavailable(reply("changes", Map.of("v", 2)));
        unavailable(Map.of("qwenVersion", "test", "inspect", Map.of("protocolVersion", 1, "error", Map.of("code", "secret"))));
        for (String code : List.of("workspace_git_stale", "workspace_git_too_large")) {
            assertThatThrownBy(() -> changes.result(BASE, Map.of("qwenVersion", "test", "inspect",
                    Map.of("protocolVersion", 1, "error", Map.of("code", code)))))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo(code);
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
        assertThatThrownBy(() -> patch.result(BASE, reply("patch", Map.of("v", 1, "patch", "partial", "truncated", true))))
                .isInstanceOf(ManagedAgentException.class);
    }

    private void unavailable(Map<String, Object> result) {
        assertThatThrownBy(() -> changes.result(BASE, result)).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(503);
            assertThat(error.getMessage()).doesNotContain("secret");
        });
    }

    private static Map<String, Object> data(List<?> files) {
        return Map.of("v", 1, "baseCommit", BASE, "head", "c".repeat(40), "snapshot", SNAPSHOT, "files", files);
    }

    private static Map<String, Object> reply(String operation, Map<?, ?> data) {
        return Map.of("qwenVersion", "test", "inspect", Map.of("protocolVersion", 1, "operation", operation, "data", data));
    }
}
