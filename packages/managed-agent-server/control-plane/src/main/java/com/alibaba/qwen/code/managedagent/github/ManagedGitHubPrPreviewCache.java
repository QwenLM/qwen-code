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

    record NormalizedQuery(int protocolVersion, String host, String state, int limit, String orderBy) {
        static final NormalizedQuery DEFAULT = new NormalizedQuery(1, "github.com", "open", 30, "created_at_desc");
    }

    record WorkspaceBucket(String tenant, String workspaceId) { }

    record BucketKey(String tenant, String actor, String workspaceId) { }

    record EpochTicket(WorkspaceBucket workspaceBucket, BucketKey actorBucket,
            long rotationEpoch, long workspaceEpoch, long actorEpoch,
            String credentialGeneration) { }

    private record CredentialStamp(String credentialGeneration, long credentialRevision, long observationSeq) { }

    record ObservedRepo(String repositoryId, String repositoryName, PreviewScope scope, String scopeActor) { }

    record LookupResult(SummaryEntry entry, EpochTicket ticket) { }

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

        boolean sameWorkspaceLocation(String otherTenant, String otherWorkspaceId, String otherCwdRelative) {
            return tenant.equals(otherTenant)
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
    private final Map<WorkspaceBucket, Long> workspaceRotationEpochs = new HashMap<>();
    private final Map<WorkspaceBucket, CredentialStamp> currentCredentials = new HashMap<>();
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
                workspaceRotationEpochs.getOrDefault(wsBucket, 0L),
                workspaceEpochs.getOrDefault(wsBucket, 0L),
                actorEpochs.getOrDefault(actorBucket, 0L),
                null);
    }

    synchronized void releaseTicket(EpochTicket ticket) {
        if (decrement(activeWorkspaceTickets, ticket.workspaceBucket())) {
            workspaceRotationEpochs.remove(ticket.workspaceBucket());
            workspaceEpochs.remove(ticket.workspaceBucket());
            currentCredentials.remove(ticket.workspaceBucket());
        }
        if (decrement(activeActorTickets, ticket.actorBucket())) {
            actorEpochs.remove(ticket.actorBucket());
        }
    }

    synchronized EpochTicket bindCredentialGeneration(EpochTicket ticket, String credentialGeneration,
            long observationSeq) {
        if (ticket == null || credentialGeneration == null) {
            return ticket;
        }
        CredentialStamp current = currentCredentials.get(ticket.workspaceBucket());
        long revision = credentialRevision(credentialGeneration);
        if (current == null || isNewerCredential(revision, observationSeq, current)) {
            currentCredentials.put(ticket.workspaceBucket(),
                    new CredentialStamp(credentialGeneration, revision, observationSeq));
        }
        return withCredentialGeneration(ticket, credentialGeneration);
    }

    // Store generations embed the DB settings_revision as "<revision>:<hash>"; DB revision order is
    // immune to post-query decrypt/parse delays reordering local observation sequences.
    private static long credentialRevision(String generation) {
        int colon = generation.indexOf(':');
        if (colon <= 0 || colon > 18) {
            return -1L;
        }
        for (int i = 0; i < colon; i++) {
            char c = generation.charAt(i);
            if (c < '0' || c > '9') {
                return -1L;
            }
        }
        return Long.parseLong(generation.substring(0, colon));
    }

    private static boolean isNewerCredential(long revision, long observationSeq, CredentialStamp current) {
        if (revision > 0L && current.credentialRevision() > 0L) {
            return revision > current.credentialRevision()
                    || (revision == current.credentialRevision() && observationSeq > current.observationSeq());
        }
        return observationSeq > current.observationSeq();
    }

    synchronized EpochTicket withCredentialGeneration(EpochTicket ticket, String credentialGeneration) {
        if (ticket == null || credentialGeneration == null
                || credentialGeneration.equals(ticket.credentialGeneration())) {
            return ticket;
        }
        return new EpochTicket(
                ticket.workspaceBucket(),
                ticket.actorBucket(),
                ticket.rotationEpoch(),
                ticket.workspaceEpoch(),
                ticket.actorEpoch(),
                credentialGeneration);
    }

    private boolean isTicketCredentialCurrent(EpochTicket ticket) {
        if (ticket.credentialGeneration() == null) {
            return true;
        }
        CredentialStamp current = currentCredentials.get(ticket.workspaceBucket());
        if (current == null || ticket.credentialGeneration().equals(current.credentialGeneration())) {
            return true;
        }
        long ticketRevision = credentialRevision(ticket.credentialGeneration());
        return ticketRevision > 0L && current.credentialRevision() > 0L
                && ticketRevision > current.credentialRevision();
    }

    synchronized boolean isEpochUnchanged(EpochTicket ticket) {
        return workspaceRotationEpochs.getOrDefault(ticket.workspaceBucket(), 0L) == ticket.rotationEpoch()
                && workspaceEpochs.getOrDefault(ticket.workspaceBucket(), 0L) == ticket.workspaceEpoch()
                && actorEpochs.getOrDefault(ticket.actorBucket(), 0L) == ticket.actorEpoch()
                && isTicketCredentialCurrent(ticket);
    }

    synchronized boolean isRotationEpochUnchanged(EpochTicket ticket) {
        return workspaceRotationEpochs.getOrDefault(ticket.workspaceBucket(), 0L) == ticket.rotationEpoch()
                && actorEpochs.getOrDefault(ticket.actorBucket(), 0L) == ticket.actorEpoch()
                && isTicketCredentialCurrent(ticket);
    }

    synchronized void noteWorkspaceScopeChange(String tenant, String workspaceId) {
        bumpWorkspaceEpoch(tenant, workspaceId);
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

    synchronized ObservedRepo findObservedRepo(String tenant, String actor, String workspaceId, String cwdRelative,
            long maxGenerationExclusive, PreviewScope observedScope, long nowNanos) {
        pruneExpired(nowNanos);
        ObservedRepo fallback = null;
        for (SummaryEntry entry : entries.values()) {
            LocalScopeKey scope = entry.key().localScope();
            if (!scope.sameWorkspaceLocation(tenant, workspaceId, cwdRelative)) {
                continue;
            }
            if (maxGenerationExclusive > 0 && entry.generation() >= maxGenerationExclusive) {
                continue;
            }
            if (observedScope != null && !matchesObservedScope(scope.actor(), entry.scope(), actor, observedScope)) {
                continue;
            }
            if (scope.actor().equals(actor)) {
                return new ObservedRepo(entry.repositoryId(), entry.repositoryName(), entry.scope(), scope.actor());
            }
            if (fallback == null) {
                fallback = new ObservedRepo(entry.repositoryId(), entry.repositoryName(), entry.scope(), scope.actor());
            }
        }
        return fallback;
    }

    synchronized LookupResult lookupFresh(LocalScopeKey localScope, long generation,
            EpochTicket ticket, long nowNanos) {
        pruneExpired(nowNanos);
        evictMismatchedScopes(localScope, generation);
        SummaryKey key = byLocalScope.get(localScope);
        if (key == null) {
            return new LookupResult(null, ticket);
        }
        SummaryEntry entry = entries.get(key);
        if (entry == null || entry.expiresNanos() - nowNanos <= 0) {
            evictKey(key);
            byLocalScope.remove(localScope, key);
            return new LookupResult(null, ticket);
        }
        return new LookupResult(entry, ticket);
    }

    synchronized boolean hasNewerConflictingEntry(LocalScopeKey localScope, String repositoryId,
            String repositoryName, long generation, long nowNanos) {
        pruneExpired(nowNanos);
        for (SummaryEntry existing : entries.values()) {
            LocalScopeKey existingScope = existing.key().localScope();
            if (!existingScope.tenant().equals(localScope.tenant())
                    || !existingScope.workspaceId().equals(localScope.workspaceId())) {
                continue;
            }
            if (existing.generation() <= generation) {
                continue;
            }
            if (!existingScope.credentialGeneration().equals(localScope.credentialGeneration())) {
                return true;
            }
            boolean sameCwd = existingScope.cwdRelative().equals(localScope.cwdRelative());
            if (sameCwd && scopeOrRepoDiffers(existingScope, existing, localScope, repositoryId, repositoryName)) {
                return true;
            }
            if (!sameCwd && existing.repositoryName().equalsIgnoreCase(repositoryName)
                    && !existing.repositoryId().equals(repositoryId)) {
                return true;
            }
        }
        return false;
    }

    synchronized void evictConflictingOlderEntries(LocalScopeKey localScope, String repositoryId,
            String repositoryName, long generation, long nowNanos) {
        pruneExpired(nowNanos);
        List<SummaryKey> superseded = null;
        boolean identityChanged = false;
        boolean credentialChanged = false;
        for (SummaryEntry existing : entries.values()) {
            LocalScopeKey existingScope = existing.key().localScope();
            if (!existingScope.tenant().equals(localScope.tenant())
                    || !existingScope.workspaceId().equals(localScope.workspaceId())
                    || existing.generation() >= generation) {
                continue;
            }
            boolean credDiffers = !existingScope.credentialGeneration().equals(localScope.credentialGeneration());
            boolean sameCwd = existingScope.cwdRelative().equals(localScope.cwdRelative());
            boolean differs = credDiffers || (sameCwd
                    && scopeOrRepoDiffers(existingScope, existing, localScope, repositoryId, repositoryName));
            boolean replacedSameRepoName = existing.repositoryName().equalsIgnoreCase(repositoryName)
                    && !existing.repositoryId().equals(repositoryId);
            if (!differs && !replacedSameRepoName) {
                continue;
            }
            identityChanged = true;
            if (credDiffers) {
                credentialChanged = true;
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
        if (!credentialChanged && identityChanged) {
            bumpWorkspaceEpoch(localScope.tenant(), localScope.workspaceId());
        }
    }

    synchronized boolean put(SummaryEntry entry, EpochTicket ticket, long nowNanos) {
        pruneExpired(nowNanos);
        if (!isEpochUnchanged(ticket) || entry.expiresNanos() - nowNanos <= 0) {
            return false;
        }
        LocalScopeKey localScope = entry.key().localScope();
        List<SummaryKey> superseded = null;
        boolean identityChanged = false;
        boolean credentialChanged = false;
        for (SummaryEntry existing : entries.values()) {
            LocalScopeKey existingScope = existing.key().localScope();
            if (!existingScope.tenant().equals(localScope.tenant())
                    || !existingScope.workspaceId().equals(localScope.workspaceId())) {
                continue;
            }
            boolean credDiffers = !existingScope.credentialGeneration().equals(localScope.credentialGeneration());
            boolean sameActorLoc = existingScope.sameLocation(localScope.tenant(), localScope.actor(),
                    localScope.workspaceId(), localScope.cwdRelative());
            boolean sameWorkspaceCwd = existingScope.cwdRelative().equals(localScope.cwdRelative());
            boolean replacedSameRepoName = existing.repositoryName().equalsIgnoreCase(entry.repositoryName())
                    && !existing.repositoryId().equals(entry.repositoryId());
            if (!credDiffers && !sameActorLoc && !sameWorkspaceCwd && !replacedSameRepoName) {
                continue;
            }
            if (sameActorLoc && existing.generation() >= entry.generation()) {
                return false;
            }
            boolean differs = credDiffers || (sameWorkspaceCwd && scopeOrRepoDiffers(
                    existingScope, existing, localScope, entry.repositoryId(), entry.repositoryName()));
            if (!sameActorLoc && !differs && !replacedSameRepoName) {
                continue;
            }
            if (existing.generation() >= entry.generation()) {
                return false;
            }
            if (differs || replacedSameRepoName) {
                identityChanged = true;
                if (credDiffers) {
                    credentialChanged = true;
                }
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
        if (!credentialChanged && identityChanged) {
            bumpWorkspaceEpoch(localScope.tenant(), localScope.workspaceId());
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

    synchronized void evictKey(SummaryKey key) {
        SummaryEntry removed = entries.remove(key);
        if (removed != null) {
            totalBytes -= removed.bytes();
            byLocalScope.remove(key.localScope(), key);
        }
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
            bumpWorkspaceRotationEpoch(tenant, workspaceId);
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

    synchronized void revokeObservedRepository(boolean proofInvalidated, boolean remoteProofRejected,
            String tenant, String observedActor, String workspaceId, String cwdRelative,
            String repositoryId, String repositoryName, PreviewScope observedScope, long maxGenerationExclusive,
            long maxObservationGeneration) {
        bumpWorkspaceEpoch(tenant, workspaceId);
        List<SummaryKey> doomed = new ArrayList<>();
        for (SummaryEntry entry : entries.values()) {
            LocalScopeKey scope = entry.key().localScope();
            if (!scope.tenant().equals(tenant) || !scope.workspaceId().equals(workspaceId)) {
                continue;
            }
            if (entry.generation() <= maxObservationGeneration
                    && matchesObservedInvalidation(proofInvalidated, remoteProofRejected, scope.actor(), scope.cwdRelative(),
                    entry.repositoryId(), entry.repositoryName(), entry.scope(), entry.generation(),
                    observedActor, cwdRelative, repositoryId, repositoryName, observedScope,
                    maxGenerationExclusive)) {
                doomed.add(entry.key());
            }
        }
        for (SummaryKey key : doomed) {
            evictKey(key);
        }
    }

    static boolean matchesObservedScope(String targetActor, PreviewScope targetScope,
            String observedActor, PreviewScope observedScope) {
        boolean sameActor = observedActor != null && observedActor.equals(targetActor);
        return observedScope.credentialGeneration().equals(targetScope.credentialGeneration())
                && observedScope.gitIdentity().equals(targetScope.gitIdentity())
                && (!sameActor || observedScope.revision().equals(targetScope.revision()));
    }

    static boolean matchesObservedInvalidation(boolean proofInvalidated, boolean remoteProofRejected,
            String targetActor, String targetCwd, String targetRepoId, String targetRepoName,
            PreviewScope targetScope, long targetGeneration,
            String observedActor, String observedCwd, String observedRepoId, String observedRepoName,
            PreviewScope observedScope, long maxGenerationExclusive) {
        boolean sameRepoId = observedRepoId != null && observedRepoId.equals(targetRepoId);
        boolean sameCwd = observedCwd != null && observedCwd.equals(targetCwd);
        boolean sameRepoName = observedRepoName != null && observedRepoName.equalsIgnoreCase(targetRepoName);
        if (proofInvalidated) {
            if (sameRepoId) {
                return true;
            }
            if (maxGenerationExclusive > 0 && targetGeneration >= maxGenerationExclusive) {
                return false;
            }
            return sameCwd || sameRepoName;
        }
        if (maxGenerationExclusive > 0 && targetGeneration < maxGenerationExclusive) {
            if (sameRepoId || sameCwd || sameRepoName) {
                return true;
            }
            return remoteProofRejected && observedRepoId == null
                    && (observedScope == null
                    || observedScope.credentialGeneration().equals(targetScope.credentialGeneration()));
        }
        if (observedScope == null) {
            return false;
        }
        if (sameCwd) {
            if (!matchesObservedScope(targetActor, targetScope, observedActor, observedScope)) {
                return false;
            }
            return observedRepoId == null || sameRepoId;
        }
        if (!observedScope.credentialGeneration().equals(targetScope.credentialGeneration())) {
            return false;
        }
        if (sameRepoId) {
            return true;
        }
        return remoteProofRejected && observedRepoId == null;
    }

    synchronized int size() {
        return entries.size();
    }

    synchronized int totalBytes() {
        return totalBytes;
    }

    synchronized int epochBucketCount() {
        return workspaceRotationEpochs.size() + workspaceEpochs.size() + actorEpochs.size();
    }

    private static boolean scopeOrRepoDiffers(LocalScopeKey existingScope, SummaryEntry existing,
            LocalScopeKey candidateScope, String repositoryId, String repositoryName) {
        boolean sameActor = existingScope.actor().equals(candidateScope.actor());
        return (sameActor && !existingScope.revision().equals(candidateScope.revision()))
                || !existingScope.credentialGeneration().equals(candidateScope.credentialGeneration())
                || !existingScope.gitIdentity().equals(candidateScope.gitIdentity())
                || !existing.repositoryId().equals(repositoryId)
                || !existing.repositoryName().equals(repositoryName);
    }

    private void evictMismatchedScopes(LocalScopeKey current, long generation) {
        List<SummaryKey> stale = null;
        for (SummaryEntry entry : entries.values()) {
            LocalScopeKey existing = entry.key().localScope();
            if (!existing.tenant().equals(current.tenant())
                    || !existing.workspaceId().equals(current.workspaceId())
                    || entry.generation() >= generation) {
                continue;
            }
            boolean credDiffers = !existing.credentialGeneration().equals(current.credentialGeneration());
            boolean sameLocDiffers = existing.sameLocation(
                    current.tenant(), current.actor(), current.workspaceId(), current.cwdRelative())
                    && !existing.equals(current);
            if (!credDiffers && !sameLocDiffers) {
                continue;
            }
            if (stale == null) {
                stale = new ArrayList<>();
            }
            stale.add(entry.key());
        }
        if (stale != null) {
            for (SummaryKey key : stale) {
                evictKey(key);
            }
        }
    }

    private void bumpWorkspaceRotationEpoch(String tenant, String workspaceId) {
        var bucket = new WorkspaceBucket(tenant, workspaceId);
        if (activeWorkspaceTickets.containsKey(bucket)) {
            long bumped = ++nextEpoch;
            workspaceRotationEpochs.put(bucket, bumped);
            workspaceEpochs.put(bucket, bumped);
        }
    }

    private void bumpWorkspaceEpoch(String tenant, String workspaceId) {
        var bucket = new WorkspaceBucket(tenant, workspaceId);
        if (activeWorkspaceTickets.containsKey(bucket)) {
            workspaceEpochs.put(bucket, ++nextEpoch);
        }
    }

    private void bumpActorEpoch(String tenant, String actor, String workspaceId) {
        var bucket = new BucketKey(tenant, actor, workspaceId);
        if (activeActorTickets.containsKey(bucket)) {
            actorEpochs.put(bucket, ++nextEpoch);
        }
    }

    private static <K> boolean decrement(Map<K, Integer> counts, K key) {
        Integer current = counts.get(key);
        if (current == null || current <= 1) {
            counts.remove(key);
            return true;
        }
        counts.put(key, current - 1);
        return false;
    }
}
