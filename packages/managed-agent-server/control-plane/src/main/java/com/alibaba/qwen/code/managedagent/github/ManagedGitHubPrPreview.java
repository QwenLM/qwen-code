package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.LongSupplier;
import java.util.function.Predicate;

public final class ManagedGitHubPrPreview {
    private record Owner(String tenant, String actor, String client, WorkspaceSelection workspace) { }
    private record Handle(Owner owner, PreviewScope scope, String repositoryId, String repositoryName,
            Map<Integer, String> heads, long expires, long sequence) { }

    private final Map<String, Handle> handles = new HashMap<>();
    private final Map<Long, Owner> pending = new HashMap<>();
    private long sequence;
    private final boolean enabled;
    private final WorkspaceGitHubExecutor executor;
    private final WorkspaceGitHubCredentialStore credentials;
    private final LongSupplier clock;

    public ManagedGitHubPrPreview(boolean enabled, WorkspaceGitHubExecutor executor,
            WorkspaceGitHubCredentialStore credentials, LongSupplier clock) {
        this.enabled = enabled;
        this.executor = executor;
        this.credentials = credentials;
        this.clock = clock;
    }

    public boolean available() {
        return enabled && executor != null && executor.supportsPreview();
    }

    public void revoke(String tenant, String actor, String workspace) {
        synchronized (handles) {
            Predicate<Owner> matches = owner -> owner.tenant().equals(tenant)
                    && owner.actor().equals(actor) && owner.workspace().workspaceId().equals(workspace);
            handles.values().removeIf(h -> matches.test(h.owner()));
            pending.values().removeIf(matches);
        }
    }

    public Map<String, Object> read(String tenant, String actor, Map<String, Object> request, boolean detail) {
        long start = clock.getAsLong();
        if (!enabled || executor == null) {
            throw unavailable();
        }
        if (!Integer.valueOf(1).equals(request.get("version")) || request.size() != (detail ? 7 : 4)
                || !(request.get("clientId") instanceof String client) || client.isBlank() || client.length() > 256
                || !(request.get("workspaceId") instanceof String workspace)
                || !(request.get("cwdRelative") instanceof String cwd) || cwd.isBlank()
                || (detail && (!(request.get("previewId") instanceof String id) || id.isBlank()
                || !(request.get("headSha") instanceof String sha) || !sha.matches("[a-f0-9]{40}")
                || !(request.get("number") instanceof Integer number) || number <= 0))) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid GitHub preview request.");
        }
        var owner = new Owner(tenant, actor, client, new WorkspaceSelection(workspace, cwd));
        String id = detail ? (String) request.get("previewId") : UUID.randomUUID().toString();
        Handle handle;
        long generation;
        synchronized (handles) {
            long now = clock.getAsLong();
            handles.values().removeIf(h -> h.expires() - now <= 0);
            handle = handles.get(id);
            if (detail && (handle == null || !owner.equals(handle.owner())
                    || !request.get("headSha").equals(handle.heads().get(request.get("number"))))) {
                throw unavailable();
            }
            if (!detail && (handles.size() >= 128 || pending.size() >= 128)) {
                throw unavailable();
            }
            generation = ++sequence;
            if (!detail) {
                pending.put(generation, owner);
            }
        }
        long expires = detail ? handle.expires() : start + TimeUnit.SECONDS.toNanos(60);
        long deadline = start + Math.min(expires - start, TimeUnit.SECONDS.toNanos(30));
        Map<String, Object> worker = detail
                ? Map.of("protocolVersion", 1, "operation", "previewChecks", "number", request.get("number"),
                        "headSha", request.get("headSha"), "repositoryId", handle.repositoryId(),
                        "repositoryName", handle.repositoryName())
                : Map.of("protocolVersion", 1, "operation", "preview");
        var task = new FutureTask<>(() -> {
            if (!available() || Thread.currentThread().isInterrupted()) {
                throw unavailable();
            }
            return executor.preview(tenant, actor, owner.workspace(), detail ? handle.scope() : null,
                    worker, () -> credentials.workspaceToken(tenant, workspace));
        });
        boolean scopeChanged = false;
        try {
            Thread.ofVirtual().name("github-pr-preview").start(task);
            var result = task.get(deadline - clock.getAsLong(), TimeUnit.NANOSECONDS);
            long observed = System.currentTimeMillis();
            Map<String, Object> github = result.github();
            if (!Integer.valueOf(1).equals(github.get("protocolVersion")) || result.scope() == null) {
                throw unavailable();
            }
            if (detail) {
                return checks(handle, id, worker, result, deadline, observed);
            }
            return summary(owner, id, result, expires, deadline, observed, generation);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (ExecutionException failure) {
            scopeChanged = failure.getCause() instanceof ManagedAgentException error
                    && ("workspace_file_scope_changed".equals(error.getCode()) || "workspace_not_found".equals(error.getCode()));
        } catch (TimeoutException | RuntimeException failure) {
            // A transient failure says nothing about other tabs' previews.
        } finally {
            task.cancel(true);
        }
        synchronized (handles) {
            if (detail) {
                handles.remove(id, handle);
            } else {
                pending.remove(generation);
            }
            if (scopeChanged) {
                // Fence older summaries without invalidating a refresh started after this read.
                handles.values().removeIf(h -> h.sequence() < generation && h.owner().equals(owner));
                discardEarlierSummaries(owner, generation);
            }
        }
        throw unavailable();
    }

    private void discardEarlierSummaries(Owner owner, long generation) {
        pending.entrySet().removeIf(e -> e.getKey() < generation && e.getValue().equals(owner));
    }

    private Map<String, Object> summary(Owner owner, String id, PreviewResult result,
            long expires, long deadline, long observed, long generation) {
        var github = result.github();
        if (github.size() != 7 || !"preview".equals(github.get("kind")) || !"PUBLIC".equals(github.get("visibility"))
                || !(github.get("repositoryId") instanceof String repoId) || repoId.isBlank() || repoId.length() > 256
                || !(github.get("repositoryName") instanceof String name)
                || !name.matches("[A-Za-z0-9_-]{1,100}/[A-Za-z0-9_.-]{1,100}") || name.endsWith("/.") || name.endsWith("/..")
                || !(github.get("rows") instanceof List<?> rows) || rows.size() > 30
                || !(github.get("hasMore") instanceof Boolean more) || (more && rows.size() != 30)) {
            throw unavailable();
        }
        Map<Integer, String> heads = new HashMap<>();
        var output = new ArrayList<Map<String, Object>>();
        for (Object value : rows) {
            if (!(value instanceof Map<?, ?> row) || row.size() != 8
                    || !(row.get("number") instanceof Integer number) || number <= 0 || number > 999999999
                    || !(row.get("headSha") instanceof String sha) || !sha.matches("[a-f0-9]{40}")
                    || heads.put(number, sha) != null || !(row.get("title") instanceof String title)
                    || !row.containsKey("author") || (row.get("author") != null && !(row.get("author") instanceof String))
                    || !(row.get("isDraft") instanceof Boolean draft)
                    || !(row.get("updatedAt") instanceof Long || row.get("updatedAt") instanceof Integer)
                    || !Map.of("state", "unconfirmed").equals(row.get("ci"))
                    && !Map.of("state", "confirmed", "value", "none").equals(row.get("ci"))) {
                throw unavailable();
            }
            String url = "https://github.com/" + name + "/pull/" + number;
            if (!url.equals(row.get("url"))) {
                throw unavailable();
            }
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("number", number);
            item.put("headSha", sha);
            item.put("title", title);
            item.put("url", url);
            item.put("author", row.get("author"));
            item.put("isDraft", draft);
            item.put("updatedAt", row.get("updatedAt"));
            item.put("ci", row.get("ci"));
            output.add(item);
        }
        var handle = new Handle(owner, result.scope(), repoId, name, Map.copyOf(heads), expires, generation);
        synchronized (handles) {
            long now = clock.getAsLong();
            long remaining = remaining(handle, deadline, now);
            if (pending.remove(generation) == null) {
                throw unavailable();
            }
            handles.values().removeIf(h -> h.expires() - now <= 0);
            Predicate<Handle> changed = h -> h.owner().equals(owner) && (!h.scope().equals(result.scope())
                    || !repoId.equals(h.repositoryId()) || !name.equals(h.repositoryName()));
            if (handles.values().stream().anyMatch(h -> h.sequence() > generation && changed.test(h))) {
                throw unavailable();
            }
            if (handles.values().removeIf(changed)) {
                // The replacement handle can itself fail before an old summary returns.
                discardEarlierSummaries(owner, generation);
            }
            if (handles.size() >= 128 || handles.putIfAbsent(id, handle) != null) {
                throw unavailable();
            }
            return Map.of("kind", "preview", "version", 1, "previewId", id, "remainingMs", remaining,
                    "observedAt", observed, "hasMore", more, "rows", output);
        }
    }

    private Map<String, Object> checks(Handle handle, String id, Map<String, Object> worker,
            PreviewResult result, long deadline, long observed) {
        var github = result.github();
        synchronized (handles) {
            if (handles.get(id) != handle || !handle.scope().equals(result.scope())) {
                throw unavailable();
            }
            long remaining = remaining(handle, deadline, clock.getAsLong());
            if (github.size() == 2 && "previewIncomplete".equals(github.get("kind"))) {
                return Map.of("kind", "previewUnavailable", "version", 1, "reason", "incomplete", "previewId", id,
                        "remainingMs", remaining, "number", worker.get("number"), "headSha", worker.get("headSha"));
            }
            if (github.size() != 8 || !"previewChecks".equals(github.get("kind"))
                    || !"PUBLIC".equals(github.get("visibility")) || !handle.repositoryId().equals(github.get("repositoryId"))
                    || !handle.repositoryName().equals(github.get("repositoryName"))
                    || !worker.get("number").equals(github.get("number")) || !worker.get("headSha").equals(github.get("headSha"))
                    || !(github.get("ci") instanceof Map<?, ?> ci) || ci.size() != 2 || !"confirmed".equals(ci.get("state"))
                    || !Set.of("none", "passing", "pending", "failing").contains(ci.get("value"))) {
                throw unavailable();
            }
            return Map.of("kind", "previewChecks", "version", 1, "previewId", id, "remainingMs", remaining,
                    "observedAt", observed, "number", worker.get("number"), "headSha", worker.get("headSha"), "ci", ci);
        }
    }

    private static long remaining(Handle handle, long deadline, long now) {
        long remaining = TimeUnit.NANOSECONDS.toMillis(handle.expires() - now);
        if (remaining < 1 || deadline - now <= 0) {
            throw unavailable();
        }
        return remaining;
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(409, "github_preview_unavailable", "GitHub preview is unavailable.");
    }
}
