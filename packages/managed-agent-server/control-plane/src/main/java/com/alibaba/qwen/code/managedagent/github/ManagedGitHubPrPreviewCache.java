package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

final class ManagedGitHubPrPreviewCache {
    static final int DEFAULT_MAX_ENTRIES = 128;
    static final int DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
    static final int DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
    private static final int EPOCH_CLEANUP_THRESHOLD = 1024;

    record NormalizedQuery(int protocolVersion, String host, String state, int limit, String orderBy) {
        static final NormalizedQuery DEFAULT = new NormalizedQuery(1, "github.com", "open", 30, "created_at_desc");
    }

    record WorkspaceBucket(String tenant, String workspaceId) { }

    record BucketKey(String tenant, String actor, String workspaceId) { }

    record EpochTicket(WorkspaceBucket workspaceBucket, BucketKey actorBucket,
            long workspaceEpoch, long actorEpoch) { }

    record LocalScopeKey(
            String tenant,
            String actor,
            String workspaceId,
            String cwdRelative,
            String revision,
            String credentialGeneration,
            String gitIdentity,
            NormalizedQuery query) {
        boolean sameLocation(String otherTenant, String otherActor, String otherWorkspaceId, String otherCwdRelative) {
            return tenant.equals(otherTenant) && actor.equals(otherActor)
                    && workspaceId.equals(otherWorkspaceId) && cwdRelative.equals(otherCwdRelative);
        }

        @Override
        public String toString() {
            return "LocalScopeKey[redacted]";
        }
    }

    record SummaryKey(LocalScopeKey localScope, String repositoryId) {
        @Override
        public String toString() {
            return "SummaryKey[redacted]";
        }
    }

    record SummaryEntry(
            SummaryKey key,
            PreviewScope scope,
            String repositoryId,
            String repositoryName,
            List<Map<String, Object>> rows,
            Map<Integer, String> heads,
            boolean hasMore,
            long startNanos,
            long expiresNanos,
            long observedAtMs,
            long cachedAtMs,
            long generation,
            int bytes) {
        @Override
        public String toString() {
            return "SummaryEntry[redacted]";
        }
    }

    private final int maxEntries;
    private final int maxTotalBytes;
    private final int maxEntryBytes;
    private final LinkedHashMap<SummaryKey, SummaryEntry> entries = new LinkedHashMap<>(128, 0.75f, true);
    private final Map<LocalScopeKey, SummaryKey> byLocalScope = new HashMap<>();
    private final Map<WorkspaceBucket, Long> workspaceEpochs = new HashMap<>();
    private final Map<BucketKey, Long> actorEpochs = new HashMap<>();
    private final Map<WorkspaceBucket, Integer> activeWorkspaceTickets = new HashMap<>();
    private final Map<BucketKey, Integer> activeActorTickets = new HashMap<>();
    private long nextEpoch;
    private int totalBytes;

    ManagedGitHubPrPreviewCache() {
        this(DEFAULT_MAX_ENTRIES, DEFAULT_MAX_TOTAL_BYTES, DEFAULT_MAX_ENTRY_BYTES);
    }

    ManagedGitHubPrPreviewCache(int maxEntries, int maxTotalBytes, int maxEntryBytes) {
        this.maxEntries = maxEntries;
        this.maxTotalBytes = maxTotalBytes;
        this.maxEntryBytes = maxEntryBytes;
    }

    static LocalScopeKey localScopeKey(String tenant, String actor, String workspaceId,
            String cwdRelative, PreviewScope scope) {
        return new LocalScopeKey(tenant, actor, workspaceId, cwdRelative,
                scope.revision(), scope.credentialGeneration(), scope.gitIdentity(), NormalizedQuery.DEFAULT);
    }

    static SummaryEntry createEntry(LocalScopeKey localScope, PreviewScope scope, String repositoryId,
            String repositoryName, List<Map<String, Object>> rows, Map<Integer, String> heads,
            boolean hasMore, long startNanos, long expiresNanos, long observedAtMs, long cachedAtMs, long generation) {
        var key = new SummaryKey(localScope, repositoryId);
        int bytes = accountedBytes(key, repositoryName, rows, hasMore,
                startNanos, expiresNanos, observedAtMs, cachedAtMs, generation);
        return new SummaryEntry(key, scope, repositoryId, repositoryName, rows, heads, hasMore,
                startNanos, expiresNanos, observedAtMs, cachedAtMs, generation, bytes);
    }

    private static int accountedBytes(SummaryKey key, String repositoryName, List<Map<String, Object>> rows,
            boolean hasMore, long startNanos, long expiresNanos, long observedAtMs, long cachedAtMs, long generation) {
        LocalScopeKey local = key.localScope();
        NormalizedQuery query = local.query();
        Map<String, Object> serialized = new LinkedHashMap<>();
        serialized.put("tenant", local.tenant());
        serialized.put("actor", local.actor());
        serialized.put("workspaceId", local.workspaceId());
        serialized.put("cwdRelative", local.cwdRelative());
        serialized.put("revision", local.revision());
        serialized.put("credentialGeneration", local.credentialGeneration());
        serialized.put("gitIdentity", local.gitIdentity());
        serialized.put("query", Map.of(
                "protocolVersion", query.protocolVersion(),
                "host", query.host(),
                "state", query.state(),
                "limit", query.limit(),
                "orderBy", query.orderBy()));
        serialized.put("repositoryId", key.repositoryId());
        serialized.put("repositoryName", repositoryName);
        serialized.put("visibility", "PUBLIC");
        serialized.put("hasMore", hasMore);
        serialized.put("rows", rows);
        serialized.put("startNanos", startNanos);
        serialized.put("expiresNanos", expiresNanos);
        serialized.put("observedAtMs", observedAtMs);
        serialized.put("cachedAtMs", cachedAtMs);
        serialized.put("generation", generation);
        return JsonCodec.encode(serialized).length;
    }

    synchronized EpochTicket captureEpoch(String tenant, String actor, String workspaceId) {
        var wsBucket = new WorkspaceBucket(tenant, workspaceId);
        var actorBucket = new BucketKey(tenant, actor, workspaceId);
        activeWorkspaceTickets.merge(wsBucket, 1, Integer::sum);
        activeActorTickets.merge(actorBucket, 1, Integer::sum);
        return new EpochTicket(
                wsBucket,
                actorBucket,
                workspaceEpochs.getOrDefault(wsBucket, 0L),
                actorEpochs.getOrDefault(actorBucket, 0L));
    }

    synchronized void releaseTicket(EpochTicket ticket) {
        decrement(activeWorkspaceTickets, ticket.workspaceBucket());
        decrement(activeActorTickets, ticket.actorBucket());
        pruneIdleEpochs();
    }

    synchronized boolean isEpochUnchanged(EpochTicket ticket) {
        return workspaceEpochs.getOrDefault(ticket.workspaceBucket(), 0L) == ticket.workspaceEpoch()
                && actorEpochs.getOrDefault(ticket.actorBucket(), 0L) == ticket.actorEpoch();
    }

    synchronized boolean hasFreshCandidate(String tenant, String actor, String workspaceId,
            String cwdRelative, long nowNanos) {
        pruneExpired(nowNanos);
        for (SummaryEntry entry : entries.values()) {
            if (entry.key().localScope().sameLocation(tenant, actor, workspaceId, cwdRelative)) {
                return true;
            }
        }
        return false;
    }

    synchronized SummaryEntry lookupFresh(LocalScopeKey localScope, long generation, long nowNanos) {
        pruneExpired(nowNanos);
        evictMismatchedScopes(localScope, generation);
        SummaryKey key = byLocalScope.get(localScope);
        if (key == null) {
            return null;
        }
        SummaryEntry entry = entries.get(key);
        if (entry == null || entry.expiresNanos() - nowNanos <= 0) {
            evictKey(key);
            byLocalScope.remove(localScope, key);
            return null;
        }
        return entry;
    }

    synchronized boolean put(SummaryEntry entry, EpochTicket ticket, long nowNanos) {
        pruneExpired(nowNanos);
        if (!isEpochUnchanged(ticket) || entry.expiresNanos() - nowNanos <= 0) {
            return false;
        }
        LocalScopeKey localScope = entry.key().localScope();
        List<SummaryKey> superseded = null;
        boolean identityChanged = false;
        for (SummaryEntry existing : entries.values()) {
            if (!existing.key().localScope().sameLocation(localScope.tenant(), localScope.actor(),
                    localScope.workspaceId(), localScope.cwdRelative())) {
                continue;
            }
            if (existing.generation() >= entry.generation()) {
                return false;
            }
            if (!existing.key().localScope().equals(localScope)
                    || !existing.repositoryId().equals(entry.repositoryId())
                    || !existing.repositoryName().equals(entry.repositoryName())) {
                identityChanged = true;
            }
            if (superseded == null) {
                superseded = new ArrayList<>();
            }
            superseded.add(existing.key());
        }
        if (superseded != null) {
            for (SummaryKey oldKey : superseded) {
                evictKey(oldKey);
            }
        }
        if (identityChanged) {
            bumpActorEpoch(localScope.tenant(), localScope.actor(), localScope.workspaceId());
        }
        if (maxEntries <= 0 || entry.bytes() > maxEntryBytes || entry.bytes() > maxTotalBytes) {
            return false;
        }
        SummaryEntry replaced = entries.put(entry.key(), entry);
        if (replaced != null) {
            totalBytes -= replaced.bytes();
        }
        byLocalScope.put(localScope, entry.key());
        totalBytes += entry.bytes();
        while (entries.size() > maxEntries || totalBytes > maxTotalBytes) {
            SummaryKey eldest = entries.firstEntry().getKey();
            evictKey(eldest);
        }
        return true;
    }

    synchronized void pruneExpired(long nowNanos) {
        List<SummaryKey> expired = null;
        for (SummaryEntry entry : entries.values()) {
            if (entry.expiresNanos() - nowNanos <= 0) {
                if (expired == null) {
                    expired = new ArrayList<>();
                }
                expired.add(entry.key());
            }
        }
        if (expired != null) {
            for (SummaryKey key : expired) {
                evictKey(key);
            }
        }
    }

    synchronized void revokeWorkspace(String tenant, String actor, String workspaceId) {
        if (actor == null) {
            bumpWorkspaceEpoch(tenant, workspaceId);
        } else {
            bumpActorEpoch(tenant, actor, workspaceId);
        }
        List<SummaryKey> doomed = new ArrayList<>();
        for (SummaryKey key : entries.keySet()) {
            LocalScopeKey scope = key.localScope();
            if (scope.tenant().equals(tenant)
                    && (actor == null || scope.actor().equals(actor))
                    && scope.workspaceId().equals(workspaceId)) {
                doomed.add(key);
            }
        }
        for (SummaryKey key : doomed) {
            evictKey(key);
        }
    }

    synchronized void revokeScope(String tenant, String actor, String workspaceId, String cwdRelative) {
        bumpActorEpoch(tenant, actor, workspaceId);
        List<SummaryKey> doomed = new ArrayList<>();
        for (SummaryKey key : entries.keySet()) {
            if (key.localScope().sameLocation(tenant, actor, workspaceId, cwdRelative)) {
                doomed.add(key);
            }
        }
        for (SummaryKey key : doomed) {
            evictKey(key);
        }
    }

    synchronized void revokeObservedRepository(String tenant, String actor, String workspaceId, String cwdRelative,
            String repositoryId, String repositoryName) {
        bumpActorEpoch(tenant, actor, workspaceId);
        List<SummaryKey> doomed = new ArrayList<>();
        for (SummaryEntry entry : entries.values()) {
            LocalScopeKey scope = entry.key().localScope();
            if (!scope.tenant().equals(tenant) || !scope.actor().equals(actor)
                    || !scope.workspaceId().equals(workspaceId)) {
                continue;
            }
            boolean sameCwd = scope.cwdRelative().equals(cwdRelative);
            boolean sameRepoId = repositoryId != null && repositoryId.equals(entry.repositoryId());
            boolean sameRepoName = repositoryName != null && repositoryName.equalsIgnoreCase(entry.repositoryName());
            if (sameCwd || sameRepoId || sameRepoName) {
                doomed.add(entry.key());
            }
        }
        for (SummaryKey key : doomed) {
            evictKey(key);
        }
    }

    synchronized int size() {
        return entries.size();
    }

    synchronized int totalBytes() {
        return totalBytes;
    }

    synchronized long epoch(String tenant, String actor, String workspaceId) {
        return Math.max(
                workspaceEpochs.getOrDefault(new WorkspaceBucket(tenant, workspaceId), 0L),
                actorEpochs.getOrDefault(new BucketKey(tenant, actor, workspaceId), 0L));
    }

    private void evictMismatchedScopes(LocalScopeKey current, long generation) {
        List<SummaryKey> stale = null;
        for (SummaryEntry entry : entries.values()) {
            LocalScopeKey existing = entry.key().localScope();
            if (existing.sameLocation(current.tenant(), current.actor(), current.workspaceId(), current.cwdRelative())
                    && !existing.equals(current) && entry.generation() < generation) {
                if (stale == null) {
                    stale = new ArrayList<>();
                }
                stale.add(entry.key());
            }
        }
        if (stale != null) {
            for (SummaryKey key : stale) {
                evictKey(key);
            }
        }
    }

    private void evictKey(SummaryKey key) {
        SummaryEntry removed = entries.remove(key);
        if (removed != null) {
            totalBytes -= removed.bytes();
            byLocalScope.remove(key.localScope(), key);
        }
    }

    private void bumpWorkspaceEpoch(String tenant, String workspaceId) {
        workspaceEpochs.put(new WorkspaceBucket(tenant, workspaceId), ++nextEpoch);
        pruneIdleEpochs();
    }

    private void bumpActorEpoch(String tenant, String actor, String workspaceId) {
        actorEpochs.put(new BucketKey(tenant, actor, workspaceId), ++nextEpoch);
        pruneIdleEpochs();
    }

    private void pruneIdleEpochs() {
        if (workspaceEpochs.size() > EPOCH_CLEANUP_THRESHOLD) {
            workspaceEpochs.keySet().removeIf(bucket -> !activeWorkspaceTickets.containsKey(bucket)
                    && entries.values().stream().noneMatch(e -> e.key().localScope().tenant().equals(bucket.tenant())
                    && e.key().localScope().workspaceId().equals(bucket.workspaceId())));
        }
        if (actorEpochs.size() > EPOCH_CLEANUP_THRESHOLD) {
            actorEpochs.keySet().removeIf(bucket -> !activeActorTickets.containsKey(bucket)
                    && entries.values().stream().noneMatch(e -> e.key().localScope().tenant().equals(bucket.tenant())
                    && e.key().localScope().actor().equals(bucket.actor())
                    && e.key().localScope().workspaceId().equals(bucket.workspaceId())));
        }
    }

    private static <K> void decrement(Map<K, Integer> counts, K key) {
        Integer current = counts.get(key);
        if (current == null || current <= 1) {
            counts.remove(key);
        } else {
            counts.put(key, current - 1);
        }
    }
}
