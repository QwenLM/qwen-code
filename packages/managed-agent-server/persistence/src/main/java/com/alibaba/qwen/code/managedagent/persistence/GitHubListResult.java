package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

record GitHubListResult(String repositoryId, String repositoryName, boolean reusable, Map<String, Object> data) {
    private static final Set<String> FIELDS = Set.of("number", "url", "title", "author", "headRefName", "baseRefName",
            "headSha", "mergeable", "state", "checks", "reviewDecision", "updatedAt");

    static GitHubListResult verified(Map<String, Object> result, String identity) {
        if ((result.size() != 1 && !(result.size() == 2 && result.get("qwenVersion") instanceof String))
                || !(result.get("github") instanceof Map<?, ?> github) || !identity.equals(github.get("gitIdentity"))
                || !Integer.valueOf(1).equals(github.get("protocolVersion"))) {
            throw unavailable();
        }
        boolean timeout = "listTimeout".equals(github.get("kind"));
        if (timeout && github.size() == 3) {
            return new GitHubListResult(null, null, false, null);
        }
        boolean failed = "listUnavailable".equals(github.get("kind"));
        if (github.size() != (timeout || failed ? 6 : 9)
                || !(github.get("repositoryId") instanceof String id) || id.isBlank() || id.length() > 256
                || !(github.get("repositoryName") instanceof String name)
                || !name.matches("[A-Za-z0-9_-]{1,100}/[A-Za-z0-9_.-]{1,100}") || name.endsWith("/.") || name.endsWith("/..")
                || !(github.get("visibility") instanceof String visibility) || !visibility.matches("PUBLIC|PRIVATE|INTERNAL")) {
            throw unavailable();
        }
        return new GitHubListResult(id, name, !failed && "PUBLIC".equals(visibility),
                timeout || failed ? null : project(github, 30, name, System.currentTimeMillis()));
    }

    record Proof(String id, String name, boolean reusable) {
        boolean revokes(Proof previous) {
            boolean sameId = id.equals(previous.id());
            boolean sameName = name.equalsIgnoreCase(previous.name());
            return previous.reusable() && (sameId || sameName) && !equals(previous);
        }
    }

    Proof proof() {
        return new Proof(repositoryId, repositoryName, reusable);
    }

    static Map<String, Object> live(Map<String, Object> github, int limit) {
        if (Integer.valueOf(1).equals(github.get("protocolVersion")) && github.get("kind") instanceof String kind) {
            if ("not_a_repo".equals(kind) || "cli_unavailable".equals(kind)) {
                return Map.of("protocolVersion", 1, "kind", kind);
            }
            if ("failed".equals(kind) && github.get("message") instanceof String message) {
                return Map.of("protocolVersion", 1, "kind", kind, "message", message);
            }
        }
        return project(github, limit, null, System.currentTimeMillis());
    }

    private static Map<String, Object> project(Map<?, ?> github, int limit, String name, long fetchedAt) {
        if (!Integer.valueOf(1).equals(github.get("protocolVersion")) || !"ok".equals(github.get("kind"))
                || !Integer.valueOf(limit).equals(github.get("limit")) || !(github.get("pullRequests") instanceof List<?> rows)
                || rows.size() > limit || !Boolean.valueOf(rows.size() == limit).equals(github.get("truncated"))) {
            throw unavailable();
        }
        var numbers = new HashSet<Integer>();
        for (Object value : rows) {
            if (!(value instanceof Map<?, ?> row) || !FIELDS.containsAll(row.keySet())
                    || !(row.get("number") instanceof Integer number) || number <= 0 || !numbers.add(number)
                    || !(row.get("title") instanceof String) || !(row.get("author") instanceof String)
                    || !(row.get("headRefName") instanceof String) || !(row.get("url") instanceof String url)
                    || !(row.get("state") instanceof String state) || !state.matches("open|draft|merged|closed")
                    || !(row.get("checks") instanceof String checks) || !checks.matches("passing|failing|pending|none")
                    || !(row.get("updatedAt") instanceof Integer || row.get("updatedAt") instanceof Long)
                    || !row.containsKey("reviewDecision") || row.get("reviewDecision") != null
                    && (!(row.get("reviewDecision") instanceof String review) || !review.matches("approved|changes_requested|review_required"))
                    || row.containsKey("baseRefName") && !(row.get("baseRefName") instanceof String)
                    || row.containsKey("mergeable") && (!(row.get("mergeable") instanceof String merge)
                    || !merge.matches("mergeable|conflicting|unknown"))
                    || (name != null || row.containsKey("headSha")) && (!(row.get("headSha") instanceof String sha)
                    || !sha.matches("[0-9a-f]{40}"))
                    || name != null && (!state.matches("open|draft") || !("https://github.com/" + name + "/pull/" + number).equals(url))) {
                throw unavailable();
            }
        }
        return BrokerValues.immutableMap(Map.of("kind", "ok", "protocolVersion", 1, "pullRequests", rows,
                "limit", limit, "truncated", rows.size() == limit, "cacheState", "live", "fetchedAt", fetchedAt));
    }

    static ManagedAgentException unavailable() {
        return new ManagedAgentException(502, "workspace_github_unavailable", "GitHub pull requests are unavailable.");
    }

    @Override
    public String toString() {
        return "GitHubListResult[redacted]";
    }
}
