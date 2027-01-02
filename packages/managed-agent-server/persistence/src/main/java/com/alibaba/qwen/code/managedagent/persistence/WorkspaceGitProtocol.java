package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

public final class WorkspaceGitProtocol {
    private static final Pattern DRIVE_PREFIX = Pattern.compile("(?s)^[a-zA-Z]:.*");
    // The index engine's /^[a-z]:/iu also folds long s and the Kelvin sign to ASCII.
    private static final Pattern INVALID_INDEX_PATH = Pattern.compile(
            "^[A-Za-z\u017F\u212A]:|[\uFFFD\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]");
    private static final Set<String> EXCLUDED_SEGMENTS = Set.of("", ".", "..", ".git", ".qwen-child-workspaces");

    private WorkspaceGitProtocol() {
    }

    static Map<String, Object> request(Map<String, Object> query) {
        if (!(query.get("operation") instanceof String operation)) {
            throw invalid();
        }
        return switch (operation) {
            case "status", "diff", "capabilities" -> {
                if (query.size() != 1) {
                    throw invalid();
                }
                yield Map.of("protocolVersion", 1, "operation", operation);
            }
            case "diffFile" -> {
                if (query.size() != 2 || !path(query.get("path"))) {
                    throw invalid();
                }
                yield Map.of("protocolVersion", 1, "operation", operation, "path", query.get("path"));
            }
            case "log" -> {
                var skip = BrokerValues.exactLong(query.getOrDefault("skip", 0));
                var limit = BrokerValues.exactLong(query.getOrDefault("limit", 50));
                if (!Set.of("operation", "skip", "limit").containsAll(query.keySet())
                        || skip == null || skip < 0 || skip > 10000 || limit == null || limit < 1 || limit > 200) {
                    throw invalid();
                }
                yield Map.of("protocolVersion", 1, "operation", operation, "skip", skip.intValue(), "limit", limit.intValue());
            }
            default -> throw invalid();
        };
    }

    // The read protocol counts UTF-16 units. Index commands use JSON Schema's code point limit.
    static boolean path(Object value) {
        return value instanceof String file && file.length() <= 1024 && !DRIVE_PREFIX.matcher(file).matches() && validPath(file);
    }

    public static boolean indexPath(Object value) {
        return value instanceof String file && file.codePointCount(0, file.length()) <= 1024
                && !INVALID_INDEX_PATH.matcher(file).find() && validPath(file);
    }

    private static boolean validPath(String file) {
        if (file.indexOf('\\') >= 0
                || file.codePoints().anyMatch(c -> Character.isISOControl(c) || Character.getType(c) == Character.SURROGATE)) {
            return false;
        }
        for (String part : file.toLowerCase(Locale.ROOT).split("/", -1)) {
            if (EXCLUDED_SEGMENTS.contains(part) || part.startsWith(".qwen-managed-")) {
                return false;
            }
        }
        return true;
    }

    static Map<String, Object> capabilities(WorkspaceFileStore.Locator locator, WorkspaceFileStore.Scope scope,
            Map<String, Object> result, boolean inspect) {
        if (!Map.of("workspaceGit", 1).equals(result)) {
            throw unsupported();
        }
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("v", 1);
        data.put("gitRead", true);
        data.put("gitInspect", inspect);
        data.put("workspaceId", scope.binding().getWorkspaceId());
        data.put("cwdRelative", scope.binding().getCwdRelative());
        if (locator.sessionId() != null) {
            data.put("sessionId", locator.sessionId());
        }
        if (scope.sessionFileScope() != null) {
            data.put("worktreeId", scope.sessionFileScope().get("worktreeId"));
            data.put("worktreeRevision", scope.sessionFileScope().get("worktreeRevision"));
        }
        return Map.of("operation", "capabilities", "data", data);
    }

    static Map<String, Object> result(Map<String, Object> git, Map<String, Object> result) {
        if (result == null || result.size() != 2 || !(result.get("qwenVersion") instanceof String version) || version.isBlank()
                || !(result.get("git") instanceof Map<?, ?> body) || !Integer.valueOf(1).equals(body.get("protocolVersion"))) {
            throw unavailable();
        }
        if (body.size() == 2 && body.get("error") instanceof Map<?, ?> error && error.size() == 1
                && error.get("code") instanceof String code) {
            throw switch (code) {
                case "invalid_request" -> invalid();
                case "workspace_git_unsupported" -> unsupported();
                case "workspace_git_scope_invalid" -> invalidScope();
                case "workspace_git_not_repository" -> new ManagedAgentException(409, code, "Not a Git repository.");
                default -> unavailable();
            };
        }
        String operation = (String) git.get("operation");
        if (body.size() != 3 || !operation.equals(body.get("operation")) || !(body.get("data") instanceof Map<?, ?> data)
                || !Integer.valueOf("status".equals(operation) ? 2 : 1).equals(data.get("v"))) {
            throw unavailable();
        }
        if ("status".equals(operation)) {
            status(data);
        } else if (data.get("available") instanceof Boolean available) {
            switch (operation) {
                case "diff" -> diff(data, available);
                case "diffFile" -> hunks(data, available, git.get("path"));
                case "log" -> log(data, available, (int) git.get("limit"));
                default -> throw unavailable();
            }
        } else {
            throw unavailable();
        }
        return Map.of("operation", operation, "data", data);
    }

    private static void status(Map<?, ?> data) {
        fields(data, "v", "branch", "detached", "hasHead", "staged", "unstaged", "untracked", "conflicted",
                "hasUpstream", "ahead", "behind", "stashCount", "computedAt", "operation");
        if (!(data.get("branch") instanceof String branch) || branch.isBlank()
                || !(data.get("detached") instanceof Boolean detached) || !(data.get("hasHead") instanceof Boolean head)
                || detached && (!head || !branch.matches("[a-fA-F0-9]{4,64}"))
                || data.containsKey("hasUpstream") && !(data.get("hasUpstream") instanceof Boolean)
                || data.containsKey("operation") && (!(data.get("operation") instanceof String op)
                || !Set.of("merge", "rebase", "cherry-pick", "revert", "bisect").contains(op))) {
            throw unavailable();
        }
        for (String name : List.of("staged", "unstaged", "untracked", "conflicted")) {
            count(data, name);
        }
        for (String name : List.of("ahead", "behind", "stashCount", "computedAt")) {
            if (data.containsKey(name)) {
                count(data, name);
            }
        }
    }

    private static void diff(Map<?, ?> data, boolean available) {
        fields(data, "v", "available", "filesCount", "linesAdded", "linesRemoved", "hiddenCount", "files");
        long total = count(data, "filesCount");
        long added = count(data, "linesAdded");
        long removed = count(data, "linesRemoved");
        if (!(data.get("files") instanceof List<?> files) || total != files.size() + count(data, "hiddenCount")
                || !available && (total != 0 || added != 0 || removed != 0)) {
            throw unavailable();
        }
        for (Object item : files) {
            if (!(item instanceof Map<?, ?> file) || !path(file.get("path"))
                    || file.containsKey("oldPath") && !path(file.get("oldPath"))) {
                throw unavailable();
            }
            fields(file, "path", "oldPath", "added", "removed", "isBinary", "isUntracked", "isDeleted", "truncated");
            for (String name : List.of("isBinary", "isUntracked", "isDeleted", "truncated")) {
                if (!(file.get(name) instanceof Boolean)) {
                    throw unavailable();
                }
            }
            for (String name : List.of("added", "removed")) {
                if (file.containsKey(name)) {
                    count(file, name);
                }
            }
        }
    }

    private static void hunks(Map<?, ?> data, boolean available, Object path) {
        fields(data, "v", "available", "path", "hunks", "truncated");
        if (!path.equals(data.get("path")) || !(data.get("hunks") instanceof List<?> hunks) || !available && !hunks.isEmpty()
                || data.containsKey("truncated") && !(data.get("truncated") instanceof Boolean)) {
            throw unavailable();
        }
        for (Object item : hunks) {
            if (!(item instanceof Map<?, ?> hunk) || hunk.size() != 5 || !strings(hunk.get("lines"))) {
                throw unavailable();
            }
            for (String name : List.of("oldStart", "oldLines", "newStart", "newLines")) {
                count(hunk, name);
            }
        }
    }

    private static void log(Map<?, ?> data, boolean available, int limit) {
        if (data.size() != 4 || !(data.get("entries") instanceof List<?> entries) || entries.size() > limit
                || !(data.get("hasMore") instanceof Boolean more) || !available && !entries.isEmpty() || more && entries.isEmpty()) {
            throw unavailable();
        }
        for (Object item : entries) {
            if (!(item instanceof Map<?, ?> entry) || !strings(entry.get("parents"))
                    || BrokerValues.exactLong(entry.get("authorDate")) == null
                    || entry.containsKey("refs") && !(entry.get("refs") instanceof String)) {
                throw unavailable();
            }
            fields(entry, "sha", "shortSha", "authorName", "authorEmail", "authorDate", "subject", "refs", "parents");
            for (String name : List.of("sha", "shortSha", "authorName", "authorEmail", "subject")) {
                if (!(entry.get(name) instanceof String)) {
                    throw unavailable();
                }
            }
        }
    }

    private static boolean strings(Object value) {
        return value instanceof List<?> list && list.stream().allMatch(String.class::isInstance);
    }

    private static void fields(Map<?, ?> data, String... allowed) {
        if (!Set.of(allowed).containsAll(data.keySet())) {
            throw unavailable();
        }
    }

    private static long count(Map<?, ?> data, String name) {
        Long value = BrokerValues.exactLong(data.get(name));
        if (value == null || value < 0 || value > 9007199254740991L) {
            throw unavailable();
        }
        return value;
    }

    static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid Git request.");
    }

    static ManagedAgentException unsupported() {
        return new ManagedAgentException(409, "workspace_git_unsupported", "Workspace Git access is not supported.");
    }

    static ManagedAgentException invalidScope() {
        return new ManagedAgentException(409, "workspace_git_scope_invalid", "Git checkout is no longer valid.");
    }

    static ManagedAgentException unavailable() {
        return new ManagedAgentException(502, "workspace_git_unavailable", "Workspace Git operation failed.");
    }
}
