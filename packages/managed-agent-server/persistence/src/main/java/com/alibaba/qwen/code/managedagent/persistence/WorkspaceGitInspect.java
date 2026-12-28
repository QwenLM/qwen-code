package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

record WorkspaceGitInspect(String sessionId, String operation, String snapshot) {
    static WorkspaceGitInspect parse(Map<String, Object> query) {
        if (!(query.get("sessionId") instanceof String session) || !session.matches("[A-Za-z0-9._:-]{1,128}")) {
            throw WorkspaceGitProtocol.invalid();
        }
        if ("changes".equals(query.get("operation")) && query.size() == 2) {
            return new WorkspaceGitInspect(session, "changes", null);
        }
        if ("patch".equals(query.get("operation")) && query.size() == 3 && hexDigest(query.get("snapshot"))) {
            return new WorkspaceGitInspect(session, "patch", (String) query.get("snapshot"));
        }
        throw WorkspaceGitProtocol.invalid();
    }

    Map<String, Object> probe(String baseCommit, String scopeVersion) {
        if (!oid(baseCommit) || !hexDigest(scopeVersion)) {
            throw WorkspaceGitProtocol.unsupported();
        }
        return snapshot == null
                ? Map.of("protocolVersion", 1, "operation", operation, "baseCommit", baseCommit, "scopeVersion", scopeVersion)
                : Map.of("protocolVersion", 1, "operation", operation, "baseCommit", baseCommit, "scopeVersion", scopeVersion, "snapshot", snapshot);
    }

    Map<String, Object> result(String baseCommit, Map<String, Object> result) {
        if (result == null || result.size() != 2 || !(result.get("qwenVersion") instanceof String version) || version.isBlank()
                || !(result.get("inspect") instanceof Map<?, ?> body) || !Integer.valueOf(1).equals(body.get("protocolVersion"))) {
            throw unavailable();
        }
        if (body.size() == 2 && body.get("error") instanceof Map<?, ?> error && error.size() == 1
                && error.get("code") instanceof String code) {
            throw switch (code) {
                case "invalid_request" -> WorkspaceGitProtocol.invalid();
                case "workspace_git_unsupported" -> WorkspaceGitProtocol.unsupported();
                case "workspace_git_scope_invalid" -> WorkspaceGitProtocol.invalidScope();
                case "workspace_git_not_repository", "workspace_git_stale", "workspace_git_conflict", "workspace_git_too_large" ->
                        new ManagedAgentException(409, code, "Session changes cannot be inspected.");
                default -> unavailable();
            };
        }
        if (body.size() != 3 || !operation.equals(body.get("operation")) || !(body.get("data") instanceof Map<?, ?> data)
                || !Integer.valueOf(1).equals(data.get("v"))) {
            throw unavailable();
        }
        if ("changes".equals(operation)) {
            changes(baseCommit, data);
        } else if (data.size() != 2 || !(data.get("patch") instanceof String patch) || patch.isBlank()
                || patch.indexOf(0) >= 0 || patch.codePoints().anyMatch(c -> Character.getType(c) == Character.SURROGATE)) {
            throw unavailable();
        }
        return Map.of("operation", operation, "data", data);
    }

    private static void changes(String baseCommit, Map<?, ?> data) {
        if (data.size() != 5 || !baseCommit.equals(data.get("baseCommit")) || !(data.get("head") instanceof String head)
                || !oid(head) || head.length() != baseCommit.length() || !hexDigest(data.get("snapshot"))
                || !(data.get("files") instanceof List<?> files)) {
            throw unavailable();
        }
        var paths = new HashSet<String>();
        for (Object item : files) {
            if (!(item instanceof Map<?, ?> row) || !(row.get("status") instanceof String status)
                    || !Set.of("A", "M", "D", "R", "binary").contains(status) || !path(row.get("path"), paths)) {
                throw unavailable();
            }
            if (row.containsKey("oldPath")) {
                if (row.size() != 3 || !("R".equals(status) || "binary".equals(status)) || !validPath(row.get("oldPath"))) {
                    throw unavailable();
                }
            } else if (row.size() != 2 || "R".equals(status)) {
                throw unavailable();
            }
        }
    }

    private static boolean path(Object value, Set<String> paths) {
        return validPath(value) && paths.add((String) value);
    }

    private static boolean validPath(Object value) {
        return value instanceof String file && WorkspaceGitProtocol.path(file)
                && !file.matches("(?s).*(?:[\\p{Cf}\\p{Zl}\\p{Zp}:]|[. ](?:/|$)).*");
    }

    private static boolean hexDigest(Object value) {
        return value instanceof String text && text.matches("[a-f0-9]{64}");
    }

    private static boolean oid(String value) {
        return value != null && value.matches("[a-f0-9]{40}|[a-f0-9]{64}") && !value.matches("0+");
    }

    static ManagedAgentException unavailable() {
        return new ManagedAgentException(503, "workspace_git_unavailable", "Session changes are unavailable.");
    }
}
