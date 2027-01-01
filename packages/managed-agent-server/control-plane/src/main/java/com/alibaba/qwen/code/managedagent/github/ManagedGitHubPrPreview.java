package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewResult;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScope;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.PreviewScopeChangedException;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrPreviewCache.EpochTicket;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrPreviewCache.LocalScopeKey;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrPreviewCache.LookupResult;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrPreviewCache.ObservedRepo;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrPreviewCache.SummaryEntry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.WorkspaceToken;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.LongSupplier;
import java.util.function.Predicate;
import java.util.function.Supplier;

public final class ManagedGitHubPrPreview {
    private static final Set<String> LEGACY_SUMMARY_KEYS = Set.of(
            "version", "clientId", "workspaceId", "cwdRelative");
    private static final Set<String> NEGOTIATED_SUMMARY_KEYS = Set.of(
            "version", "clientId", "workspaceId", "cwdRelative", "summaryCacheMode");
    private static final Set<String> DETAIL_KEYS = Set.of(
            "version", "clientId", "workspaceId", "cwdRelative", "previewId", "headSha", "number");
    private static final Set<String> WORKSPACE_DENIAL_CODES = Set.of(
            "workspace_not_found",
            "workspace_forbidden",
            "workspace_files_unsupported",
            "workspace_files_disabled",
            "workspace_unavailable",
            "runtime_node_forbidden",
            "workspace_shared_directory",
            "actor_scope_mismatch");
    private static final Map<String, Object> CI_UNCONFIRMED = Map.of("state", "unconfirmed");
    private static final Map<String, Object> CI_CONFIRMED_NONE = Map.of("state", "confirmed", "value", "none");

    private enum FailureKind {
        TRANSIENT,
        SCOPE_CHANGED,
        WORKSPACE_DENIED,
        PROOF_INVALIDATED
    }

    private static final class ProofInvalidatedException extends RuntimeException {
        private final String repositoryId;
        private final String repositoryName;

        ProofInvalidatedException(String repositoryId, String repositoryName) {
            super(null, null, false, false);
            this.repositoryId = repositoryId;
            this.repositoryName = repositoryName;
        }
    }

    private record Owner(String tenant, String actor, String client, WorkspaceSelection workspace) {
        boolean sameWorkspace(String otherTenant, String otherActor, String otherWorkspace) {
            return tenant.equals(otherTenant)
                    && (otherActor == null || actor.equals(otherActor))
                    && workspace.workspaceId().equals(otherWorkspace);
        }
    }

    private record Handle(Owner owner, PreviewScope scope, String repositoryId, String repositoryName,
            Map<Integer, String> heads, long expires, long sequence) { }

    private record Pending(Owner owner, String credentialGeneration) { }

    private record HitContext(String repositoryId, String repositoryName, long observedGeneration) { }

    private record ValidatedSummary(String repositoryId, String repositoryName,
            List<Map<String, Object>> rows, Map<Integer, String> heads, boolean hasMore) { }

    private final Map<String, Handle> handles = new HashMap<>();
    private final Map<Long, Pending> pending = new HashMap<>();
    private long sequence;
    private final AtomicLong credentialObservationSequence = new AtomicLong();
    private final boolean enabled;
    private final boolean previewCacheActive;
    private final WorkspaceGitHubExecutor executor;
    private final WorkspaceGitHubCredentialStore credentials;
    private final LongSupplier clock;
    private final ManagedGitHubPrPreviewCache cache;

    public ManagedGitHubPrPreview(boolean enabled, WorkspaceGitHubExecutor executor,
            WorkspaceGitHubCredentialStore credentials, LongSupplier clock) {
        this(enabled, false, false, executor, credentials, clock);
    }

    public ManagedGitHubPrPreview(boolean enabled, boolean previewCacheEnabled, boolean previewCacheApproved,
            WorkspaceGitHubExecutor executor, WorkspaceGitHubCredentialStore credentials, LongSupplier clock) {
        this(enabled, previewCacheEnabled && previewCacheApproved, executor, credentials, clock,
                new ManagedGitHubPrPreviewCache());
    }

    ManagedGitHubPrPreview(boolean enabled, boolean previewCacheActive, WorkspaceGitHubExecutor executor,
            WorkspaceGitHubCredentialStore credentials, LongSupplier clock, ManagedGitHubPrPreviewCache cache) {
        this.enabled = enabled;
        this.previewCacheActive = previewCacheActive;
        this.executor = executor;
        this.credentials = credentials;
        this.clock = clock;
        this.cache = cache;
    }

    public boolean available() {
        return enabled && executor != null && executor.supportsPreview();
    }

    public boolean previewCacheAvailable() {
        return previewCacheActive && available();
    }

    public void revoke(String tenant, String actor, String workspace) {
        if (tenant == null || workspace == null || workspace.isBlank()
                || workspace.length() > 256 || workspace.codePointCount(0, workspace.length()) > 128) {
            return;
        }
        synchronized (handles) {
            Predicate<Owner> matches = owner -> owner.sameWorkspace(tenant, actor, workspace);
            handles.values().removeIf(h -> matches.test(h.owner()));
            pending.values().removeIf(p -> matches.test(p.owner()));
            if (previewCacheActive) {
                cache.revokeWorkspace(tenant, actor, workspace);
            }
        }
    }

    int cacheSize() {
        return cache.size();
    }

    int cacheBytes() {
        return cache.totalBytes();
    }

    int epochBucketCount() {
        return cache.epochBucketCount();
    }

    int activeHandles() {
        synchronized (handles) {
            return handles.size();
        }
    }

    boolean holdsPreviewMonitors() {
        return Thread.holdsLock(handles) || Thread.holdsLock(cache);
    }

    public Map<String, Object> read(String tenant, String actor, Map<String, Object> request, boolean detail) {
        long start = clock.getAsLong();
        if (request == null) {
            throw invalidRequest();
        }
        String cacheMode = null;
        if (!detail && request.containsKey("summaryCacheMode")) {
            if (!enabled || !previewCacheActive || executor == null
                    || !NEGOTIATED_SUMMARY_KEYS.equals(request.keySet())) {
                throw invalidRequest();
            }
            Object rawMode = request.get("summaryCacheMode");
            if (!(rawMode instanceof String mode) || (!"prefer".equals(mode) && !"refresh".equals(mode))) {
                throw invalidRequest();
            }
            cacheMode = mode;
        } else {
            if (!enabled || executor == null) {
                throw unavailable();
            }
            if (detail ? !DETAIL_KEYS.equals(request.keySet()) : !LEGACY_SUMMARY_KEYS.equals(request.keySet())) {
                throw invalidRequest();
            }
        }
        if (!Integer.valueOf(1).equals(request.get("version"))
                || !(request.get("clientId") instanceof String client) || client.isBlank()
                || client.length() > 512 || client.codePointCount(0, client.length()) > 256
                || !(request.get("workspaceId") instanceof String workspace)
                || workspace.isBlank() || workspace.length() > 128
                || !(request.get("cwdRelative") instanceof String cwd) || cwd.isBlank()
                || cwd.length() > 2048 || cwd.codePointCount(0, cwd.length()) > 1024
                || (detail && (!(request.get("previewId") instanceof String previewId) || previewId.isBlank()
                || !(request.get("headSha") instanceof String sha) || !sha.matches("[a-f0-9]{40}")
                || !(request.get("number") instanceof Integer number) || number <= 0))) {
            throw invalidRequest();
        }
        var selection = new WorkspaceSelection(workspace, cwd);
        var owner = new Owner(tenant, actor, client, selection);
        boolean negotiated = cacheMode != null;
        boolean preferCache = "prefer".equals(cacheMode);
        String id = detail ? (String) request.get("previewId") : UUID.randomUUID().toString();
        Handle handle;
        long generation;
        EpochTicket ticket = null;
        long requestDeadline = start + TimeUnit.SECONDS.toNanos(30);
        WorkspaceToken initialToken = !detail && previewCacheActive
                ? readCredential(requestDeadline, () -> credentials.workspaceToken(tenant, workspace)) : null;
        long initialTokenSeq = initialToken == null ? -1L : credentialObservationSequence.incrementAndGet();
        String initialGeneration = initialToken == null ? null : initialToken.generation();
        boolean tryHotHit = false;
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
                pending.put(generation, new Pending(owner, initialGeneration));
            }
            if (previewCacheActive) {
                ticket = cache.captureEpoch(tenant, actor, workspace);
                // A stale read can finish after rotation with no time left for a cleanup re-read.
                ticket = cache.bindCredentialGeneration(ticket, initialGeneration, initialTokenSeq);
                tryHotHit = preferCache
                        && cache.hasFreshCandidate(tenant, actor, workspace, selection.cwdRelative(), now);
            }
        }

        long expires = detail ? handle.expires() : start + TimeUnit.SECONDS.toNanos(60);
        long deadline = start + Math.min(expires - start, requestDeadline - start);
        FailureKind failureKind = FailureKind.TRANSIENT;
        String invalidatedRepoId = null;
        String invalidatedRepoName = null;
        boolean remoteProofRejected = false;
        var observedScope = new AtomicReference<PreviewScope>(detail ? handle.scope() : null);
        var hitContext = new AtomicReference<HitContext>();
        var ticketRef = new AtomicReference<>(ticket);
        var tokenTracker = new TokenTracker(tenant, workspace, initialToken, initialTokenSeq);
        ManagedAgentException directClientError = null;
        boolean succeeded = false;
        try {
            if (tryHotHit) {
                Map<String, Object> hit = tryServeCachedSummary(
                        owner, id, start, deadline, generation, ticketRef, observedScope, hitContext, tokenTracker);
                if (hit != null) {
                    succeeded = true;
                    return hit;
                }
            }
            Map<String, Object> worker = detail
                    ? Map.of("protocolVersion", 1, "operation", "previewChecks", "number", request.get("number"),
                            "headSha", request.get("headSha"), "repositoryId", handle.repositoryId(),
                            "repositoryName", handle.repositoryName())
                    : Map.of("protocolVersion", 1, "operation", "preview");
            var result = runBounded(deadline, () -> {
                if (Thread.currentThread().isInterrupted()) {
                    throw unavailable();
                }
                if (!available()) {
                    throw negotiated ? invalidRequest() : unavailable();
                }
                return executor.preview(tenant, actor, owner.workspace(), detail ? handle.scope() : null,
                        worker, tokenTracker.supplier);
            });
            long observed = System.currentTimeMillis();
            Map<String, Object> github = result.github();
            if (!Integer.valueOf(1).equals(github.get("protocolVersion")) || result.scope() == null) {
                throw unavailable();
            }
            if (!detail) {
                observedScope.set(result.scope());
            }
            Map<String, Object> response = detail
                    ? checks(handle, id, worker, result, deadline, observed, ticketRef.get())
                    : summary(owner, id, result, start, expires, deadline, observed,
                            generation, negotiated, ticketRef, tokenTracker);
            succeeded = true;
            return response;
        } catch (ProofInvalidatedException invalidated) {
            failureKind = FailureKind.PROOF_INVALIDATED;
            invalidatedRepoId = invalidated.repositoryId;
            invalidatedRepoName = invalidated.repositoryName;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (ExecutionException failure) {
            Throwable cause = failure.getCause();
            if (isInvalidRequest(cause)) {
                directClientError = (ManagedAgentException) cause;
            } else {
                failureKind = classifyFailure(cause);
                if (cause instanceof ProofInvalidatedException invalidated) {
                    invalidatedRepoId = invalidated.repositoryId;
                    invalidatedRepoName = invalidated.repositoryName;
                } else if (cause instanceof PreviewScopeChangedException scopeChangedEx) {
                    if (observedScope.get() == null && scopeChangedEx.scope() != null) {
                        observedScope.set(scopeChangedEx.scope());
                    }
                    remoteProofRejected = scopeChangedEx.remoteProofRejected();
                }
            }
        } catch (TimeoutException | RuntimeException failure) {
            if (isInvalidRequest(failure)) {
                directClientError = (ManagedAgentException) failure;
            } else {
                failureKind = classifyFailure(failure);
                if (failure instanceof PreviewScopeChangedException scopeChangedEx) {
                    if (observedScope.get() == null && scopeChangedEx.scope() != null) {
                        observedScope.set(scopeChangedEx.scope());
                    }
                    remoteProofRejected = scopeChangedEx.remoteProofRejected();
                }
            }
        } finally {
            EpochTicket activeTicket = ticketRef.get();
            try {
                if (!succeeded) {
                    HitContext hit = hitContext.get();
                    long effectiveGeneration = detail ? handle.sequence()
                            : (hit != null ? hit.observedGeneration() : generation);
                    String repoId = invalidatedRepoId != null ? invalidatedRepoId
                            : (hit != null ? hit.repositoryId() : null);
                    String repoName = invalidatedRepoName != null ? invalidatedRepoName
                            : (hit != null ? hit.repositoryName() : null);
                    applyFailure(owner, id, handle, detail, generation, effectiveGeneration, activeTicket,
                            failureKind, remoteProofRejected, repoId, repoName, observedScope.get(), tokenTracker, deadline);
                }
            } finally {
                if (activeTicket != null) {
                    cache.releaseTicket(activeTicket);
                }
            }
        }
        if (directClientError != null) {
            throw directClientError;
        }
        throw unavailable();
    }

    private Map<String, Object> tryServeCachedSummary(Owner owner, String id, long start, long deadline,
            long generation, AtomicReference<EpochTicket> ticketRef, AtomicReference<PreviewScope> observedScope,
            AtomicReference<HitContext> hitContext, TokenTracker tokenTracker)
            throws ExecutionException, InterruptedException, TimeoutException {
        String tenant = owner.tenant();
        String actor = owner.actor();
        String workspace = owner.workspace().workspaceId();
        String cwd = owner.workspace().cwdRelative();

        PreviewScope beforeScope = runBounded(deadline, () -> verifyLocalScope(owner, tokenTracker));
        if (beforeScope == null) {
            throw unavailable();
        }
        observedScope.set(beforeScope);
        LocalScopeKey localScope = ManagedGitHubPrPreviewCache.localScopeKey(
                tenant, actor, workspace, cwd, beforeScope);
        SummaryEntry entry;
        synchronized (handles) {
            EpochTicket ticket = cache.bindCredentialGeneration(
                    ticketRef.get(), beforeScope.credentialGeneration(), tokenTracker.observationSeq());
            ticketRef.set(ticket);
            if (!pending.containsKey(generation) || !cache.isEpochUnchanged(ticket)) {
                throw unavailable();
            }
            long now = clock.getAsLong();
            handles.values().removeIf(h -> h.expires() - now <= 0);
            LookupResult lookup = cache.lookupFresh(localScope, generation, ticket, now);
            ticketRef.set(lookup.ticket());
            entry = lookup.entry();
            Predicate<Handle> staleCred = h -> h.owner().sameWorkspace(tenant, null, workspace)
                    && !h.scope().credentialGeneration().equals(beforeScope.credentialGeneration());
            removeOlderConflicts(owner, beforeScope, null, null, staleCred, generation);
            if (entry != null) {
                SummaryEntry candidate = entry;
                boolean superseded = handles.values().stream()
                        .anyMatch(h -> h.sequence() > candidate.generation()
                        && conflictsWithHandle(h, owner, beforeScope,
                        candidate.repositoryId(), candidate.repositoryName()));
                if (superseded) {
                    cache.evictKey(entry.key());
                    entry = null;
                }
            }
        }
        if (entry == null) {
            return null;
        }
        SummaryEntry selected = entry;
        hitContext.set(new HitContext(selected.repositoryId(), selected.repositoryName(), selected.generation()));
        long hitDeadline = start + Math.min(selected.expiresNanos() - start, deadline - start);
        if (selected.expiresNanos() - clock.getAsLong() <= 0 || hitDeadline - clock.getAsLong() <= 0) {
            cache.pruneExpired(clock.getAsLong());
            throw unavailable();
        }
        PreviewScope afterScope = runBounded(hitDeadline, () -> verifyLocalScope(owner, tokenTracker));
        if (!beforeScope.equals(afterScope)) {
            throw new ManagedAgentException(409, "workspace_file_scope_changed", "Workspace scope changed.");
        }
        long observedGeneration = selected.generation();
        var handle = new Handle(owner, beforeScope, selected.repositoryId(), selected.repositoryName(),
                selected.heads(), selected.expiresNanos(), observedGeneration);
        synchronized (handles) {
            long now = clock.getAsLong();
            if (selected.expiresNanos() - now <= 0) {
                cache.pruneExpired(now);
                throw unavailable();
            }
            handles.values().removeIf(h -> h.expires() - now <= 0);
            Predicate<Handle> changed = h -> conflictsWithHandle(h, owner, beforeScope,
                    selected.repositoryId(), selected.repositoryName());
            boolean superseded = handles.values().stream()
                    .anyMatch(h -> h.sequence() > observedGeneration && changed.test(h))
                    || cache.hasNewerConflictingEntry(selected.key().localScope(),
                    selected.repositoryId(), selected.repositoryName(), observedGeneration, now);
            if (superseded) {
                cache.evictKey(selected.key());
            }
            long remaining = remaining(selected.expiresNanos(), hitDeadline, now);
            if (superseded || !enabled || !previewCacheActive || pending.remove(generation) == null
                    || !cache.isEpochUnchanged(ticketRef.get())) {
                throw unavailable();
            }
            if (removeOlderConflicts(owner, beforeScope, selected.repositoryId(), selected.repositoryName(),
                    changed, observedGeneration)) {
                cache.noteWorkspaceScopeChange(tenant, workspace);
            }
            if (handles.size() >= 128 || handles.putIfAbsent(id, handle) != null) {
                throw unavailable();
            }
            return buildSummaryResponse(id, remaining, selected.observedAtMs(), selected.hasMore(), selected.rows(),
                    true, true, selected.cachedAtMs());
        }
    }

    private PreviewScope verifyLocalScope(Owner owner, TokenTracker tokenTracker) {
        if (Thread.currentThread().isInterrupted()) {
            throw unavailable();
        }
        if (!previewCacheAvailable()) {
            throw invalidRequest();
        }
        return executor.verifyPreviewScope(owner.tenant(), owner.actor(), owner.workspace(),
                tokenTracker.supplier);
    }

    private static boolean isInvalidRequest(Throwable cause) {
        return cause instanceof ManagedAgentException error
                && error.getStatus() == 400
                && "invalid_request".equals(error.getCode());
    }

    private <T> T runBounded(long deadline, Callable<T> action)
            throws ExecutionException, InterruptedException, TimeoutException {
        long timeoutNanos = deadline - clock.getAsLong();
        if (timeoutNanos <= 0) {
            throw new TimeoutException("Preview deadline exceeded.");
        }
        var task = new FutureTask<>(action);
        try {
            Thread.ofVirtual().name("github-pr-preview").start(task);
            return task.get(timeoutNanos, TimeUnit.NANOSECONDS);
        } finally {
            task.cancel(true);
        }
    }

    private WorkspaceToken readCredential(long deadline, Callable<WorkspaceToken> read) {
        try {
            return runBounded(deadline, read);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw unavailable();
        } catch (ExecutionException failure) {
            if (failure.getCause() instanceof ManagedAgentException error) {
                throw error;
            }
            throw unavailable();
        } catch (TimeoutException | RuntimeException failure) {
            throw unavailable();
        }
    }

    private void applyFailure(Owner owner, String id, Handle handle, boolean detail, long requestGeneration,
            long effectiveGeneration, EpochTicket ticket, FailureKind failureKind, boolean remoteProofRejected,
            String repoId, String repoName, PreviewScope observedScope, TokenTracker tokenTracker, long deadline) {
        if (failureKind != FailureKind.TRANSIENT && ticket != null
                && observedScope != null && observedScope.credentialGeneration() != null) {
            try {
                WorkspaceToken storeToken = readCredential(deadline, tokenTracker::freshToken);
                if (storeToken != null && storeToken.generation() != null
                        && !storeToken.generation().equals(observedScope.credentialGeneration())) {
                    cache.bindCredentialGeneration(ticket, storeToken.generation(), tokenTracker.observationSeq());
                }
            } catch (RuntimeException ignored) {
                // Credential store read failures must not mask the original preview failure.
            }
        }
        String tenant = owner.tenant();
        String actor = owner.actor();
        String workspace = owner.workspace().workspaceId();
        String cwd = owner.workspace().cwdRelative();
        synchronized (handles) {
            boolean removedOwn = detail ? handles.remove(id, handle) : pending.remove(requestGeneration) != null;
            if (failureKind == FailureKind.TRANSIENT) {
                return;
            }
            EpochTicket boundTicket = ticket != null && observedScope != null
                    ? cache.withCredentialGeneration(ticket, observedScope.credentialGeneration()) : ticket;
            boolean alreadyFenced = boundTicket != null
                    ? !cache.isRotationEpochUnchanged(boundTicket)
                    : (!detail && !removedOwn);
            if (alreadyFenced) {
                return;
            }
            if (failureKind == FailureKind.WORKSPACE_DENIED) {
                handles.values().removeIf(h -> h.owner().sameWorkspace(tenant, actor, workspace));
                pending.values().removeIf(p -> p.owner().sameWorkspace(tenant, actor, workspace));
                if (previewCacheActive) {
                    cache.revokeWorkspace(tenant, actor, workspace);
                }
                return;
            }
            boolean proofInvalidated = failureKind == FailureKind.PROOF_INVALIDATED;
            String effectiveRepoId = repoId;
            String effectiveRepoName = repoName;
            PreviewScope effectiveScope = observedScope;
            String effectiveScopeActor = actor;
            if (detail && handle != null) {
                effectiveRepoId = effectiveRepoId != null ? effectiveRepoId : handle.repositoryId();
                effectiveRepoName = effectiveRepoName != null ? effectiveRepoName : handle.repositoryName();
                effectiveScope = effectiveScope != null ? effectiveScope : handle.scope();
            } else {
                if (previewCacheActive && (effectiveRepoId == null || effectiveRepoName == null
                        || effectiveScope == null)) {
                    ObservedRepo observed = cache.findObservedRepo(
                            tenant, actor, workspace, cwd, effectiveGeneration, effectiveScope, clock.getAsLong());
                    if (observed != null) {
                        effectiveRepoId = effectiveRepoId != null ? effectiveRepoId : observed.repositoryId();
                        effectiveRepoName = effectiveRepoName != null ? effectiveRepoName : observed.repositoryName();
                        if (effectiveScope == null) {
                            effectiveScope = observed.scope();
                            effectiveScopeActor = observed.scopeActor();
                        }
                    }
                }
                if (effectiveRepoId == null || effectiveRepoName == null || effectiveScope == null) {
                    Handle matched = null;
                    for (Handle candidate : handles.values()) {
                        if (candidate.sequence() >= effectiveGeneration
                                || !candidate.owner().sameWorkspace(tenant, null, workspace)
                                || !candidate.owner().workspace().cwdRelative().equals(cwd)) {
                            continue;
                        }
                        if (effectiveScope != null && !ManagedGitHubPrPreviewCache.matchesObservedScope(
                                candidate.owner().actor(), candidate.scope(), effectiveScopeActor, effectiveScope)) {
                            continue;
                        }
                        if (candidate.owner().actor().equals(actor)) {
                            matched = candidate;
                            break;
                        }
                        if (matched == null) {
                            matched = candidate;
                        }
                    }
                    if (matched != null) {
                        effectiveRepoId = effectiveRepoId != null ? effectiveRepoId : matched.repositoryId();
                        effectiveRepoName = effectiveRepoName != null ? effectiveRepoName : matched.repositoryName();
                        if (effectiveScope == null) {
                            effectiveScope = matched.scope();
                            effectiveScopeActor = matched.owner().actor();
                        }
                    }
                }
            }
            String matchRepoId = effectiveRepoId;
            String matchRepoName = effectiveRepoName;
            PreviewScope matchScope = effectiveScope;
            String matchScopeActor = effectiveScopeActor;
            // A cache hit and its source share an observation. Only strictly newer observations survive.
            long maxObservationGeneration = detail && !removedOwn && !proofInvalidated && !remoteProofRejected
                    ? effectiveGeneration : Long.MAX_VALUE;
            handles.values().removeIf(h -> h.owner().sameWorkspace(tenant, null, workspace)
                    && h.sequence() <= maxObservationGeneration
                    && ManagedGitHubPrPreviewCache.matchesObservedInvalidation(proofInvalidated, remoteProofRejected,
                    h.owner().actor(), h.owner().workspace().cwdRelative(),
                    h.repositoryId(), h.repositoryName(), h.scope(), h.sequence(),
                    matchScopeActor, cwd, matchRepoId, matchRepoName, matchScope, effectiveGeneration));
            pending.entrySet().removeIf(e -> e.getKey() < requestGeneration
                    && e.getValue().owner().sameWorkspace(tenant, null, workspace)
                    && (e.getValue().owner().workspace().cwdRelative().equals(cwd)
                    || (remoteProofRejected && matchRepoId == null)));
            if (previewCacheActive) {
                cache.revokeObservedRepository(proofInvalidated, remoteProofRejected,
                        tenant, matchScopeActor, workspace, cwd,
                        matchRepoId, matchRepoName, matchScope, effectiveGeneration, maxObservationGeneration);
            }
        }
    }

    // Returns whether the caller needs to advance the workspace scope epoch.
    private boolean removeOlderConflicts(Owner owner, PreviewScope currentScope, String currentRepoId,
            String currentRepoName, Predicate<Handle> changed, long maxGenerationExclusive) {
        boolean staleCredential = false;
        boolean scopeChanged = false;
        boolean replacedRepository = false;
        var iterator = handles.values().iterator();
        while (iterator.hasNext()) {
            Handle existing = iterator.next();
            if (existing.sequence() < maxGenerationExclusive && changed.test(existing)) {
                staleCredential |= !existing.scope().credentialGeneration().equals(currentScope.credentialGeneration());
                scopeChanged |= conflictsWithIdentity(existing, owner, currentScope, currentRepoId, currentRepoName);
                if (currentRepoId != null && currentRepoName != null
                        && existing.repositoryName().equalsIgnoreCase(currentRepoName)
                        && !existing.repositoryId().equals(currentRepoId)) {
                    replacedRepository = true;
                }
                iterator.remove();
            }
        }
        String tenant = owner.tenant();
        String workspace = owner.workspace().workspaceId();
        if (staleCredential) {
            // A request may already be using the new credential when another tab removes the old handle.
            pending.entrySet().removeIf(e -> e.getKey() < maxGenerationExclusive
                    && e.getValue().owner().sameWorkspace(tenant, null, workspace)
                    && !currentScope.credentialGeneration().equals(e.getValue().credentialGeneration()));
        }
        if (scopeChanged) {
            // A simultaneous identity change must still fence old work if the replacement handle disappears.
            boolean allCwds = replacedRepository;
            String cwd = owner.workspace().cwdRelative();
            pending.entrySet().removeIf(e -> e.getKey() < maxGenerationExclusive
                    && e.getValue().owner().sameWorkspace(tenant, null, workspace)
                    && (allCwds || e.getValue().owner().workspace().cwdRelative().equals(cwd)));
        }
        return scopeChanged && !staleCredential;
    }

    private static boolean conflictsWithHandle(Handle existing, Owner candidateOwner, PreviewScope candidateScope,
            String candidateRepoId, String candidateRepoName) {
        if (!existing.owner().sameWorkspace(candidateOwner.tenant(), null, candidateOwner.workspace().workspaceId())) {
            return false;
        }
        return !existing.scope().credentialGeneration().equals(candidateScope.credentialGeneration())
                || conflictsWithIdentity(existing, candidateOwner, candidateScope, candidateRepoId, candidateRepoName);
    }

    private static boolean conflictsWithIdentity(Handle existing, Owner candidateOwner, PreviewScope candidateScope,
            String candidateRepoId, String candidateRepoName) {
        boolean sameCwd = existing.owner().workspace().cwdRelative().equals(candidateOwner.workspace().cwdRelative());
        if (!sameCwd) {
            return existing.repositoryName().equalsIgnoreCase(candidateRepoName)
                    && !existing.repositoryId().equals(candidateRepoId);
        }
        boolean sameActor = existing.owner().actor().equals(candidateOwner.actor());
        return (sameActor && !existing.scope().revision().equals(candidateScope.revision()))
                || !existing.scope().gitIdentity().equals(candidateScope.gitIdentity())
                || (candidateRepoId != null && !existing.repositoryId().equals(candidateRepoId))
                || (candidateRepoName != null && !existing.repositoryName().equals(candidateRepoName));
    }

    private static String errorCode(Throwable cause) {
        if (cause instanceof ManagedAgentException error) {
            return error.getCode();
        }
        if (cause instanceof RuntimeBrokerException error) {
            return error.getCode();
        }
        return null;
    }

    private static FailureKind classifyFailure(Throwable cause) {
        if (cause instanceof ProofInvalidatedException) {
            return FailureKind.PROOF_INVALIDATED;
        }
        String code = errorCode(cause);
        if (code != null) {
            if (WORKSPACE_DENIAL_CODES.contains(code)) {
                return FailureKind.WORKSPACE_DENIED;
            }
            if ("workspace_file_scope_changed".equals(code)) {
                return FailureKind.SCOPE_CHANGED;
            }
        }
        return FailureKind.TRANSIENT;
    }

    private static ValidatedSummary validateSummary(Map<String, Object> github) {
        if ("preview".equals(github.get("kind")) && github.get("visibility") instanceof String visibility
                && !"PUBLIC".equals(visibility)) {
            String repoId = github.get("repositoryId") instanceof String s && !s.isBlank() ? s : null;
            String repoName = github.get("repositoryName") instanceof String s && !s.isBlank() ? s : null;
            throw new ProofInvalidatedException(repoId, repoName);
        }
        if (github.size() != 7 || !"preview".equals(github.get("kind")) || !"PUBLIC".equals(github.get("visibility"))
                || !(github.get("repositoryId") instanceof String repoId) || repoId.isBlank() || repoId.length() > 256
                || !(github.get("repositoryName") instanceof String name)
                || !name.matches("[A-Za-z0-9_-]{1,100}/[A-Za-z0-9_.-]{1,100}")
                || name.endsWith("/.") || name.endsWith("/..")
                || !(github.get("rows") instanceof List<?> rows) || rows.size() > 30
                || !(github.get("hasMore") instanceof Boolean more) || (more && rows.size() != 30)) {
            throw unavailable();
        }
        Map<Integer, String> heads = new HashMap<>();
        var output = new ArrayList<Map<String, Object>>(rows.size());
        for (Object value : rows) {
            if (!(value instanceof Map<?, ?> row) || row.size() != 8
                    || !(row.get("number") instanceof Integer number) || number <= 0 || number > 999999999
                    || !(row.get("headSha") instanceof String sha) || !sha.matches("[a-f0-9]{40}")
                    || heads.put(number, sha) != null || !(row.get("title") instanceof String title)
                    || !row.containsKey("author")
                    || (row.get("author") != null && !(row.get("author") instanceof String))
                    || !(row.get("isDraft") instanceof Boolean draft)
                    || !(row.get("updatedAt") instanceof Long || row.get("updatedAt") instanceof Integer)
                    || (!CI_UNCONFIRMED.equals(row.get("ci")) && !CI_CONFIRMED_NONE.equals(row.get("ci")))) {
                throw unavailable();
            }
            String url = "https://github.com/" + name + "/pull/" + number;
            if (!url.equals(row.get("url"))) {
                throw unavailable();
            }
            Map<String, Object> ci = CI_CONFIRMED_NONE.equals(row.get("ci")) ? CI_CONFIRMED_NONE : CI_UNCONFIRMED;
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("number", number);
            item.put("headSha", sha);
            item.put("title", title);
            item.put("url", url);
            item.put("author", row.get("author"));
            item.put("isDraft", draft);
            item.put("updatedAt", row.get("updatedAt"));
            item.put("ci", ci);
            output.add(Collections.unmodifiableMap(item));
        }
        return new ValidatedSummary(repoId, name, List.copyOf(output), Map.copyOf(heads), more);
    }

    private Map<String, Object> summary(Owner owner, String id, PreviewResult result, long start, long expires,
            long deadline, long observed, long generation, boolean negotiated, AtomicReference<EpochTicket> ticketRef, TokenTracker tokenTracker) {
        ValidatedSummary validated = validateSummary(result.github());
        LocalScopeKey observedLocalScope = previewCacheActive
                ? ManagedGitHubPrPreviewCache.localScopeKey(
                owner.tenant(), owner.actor(), owner.workspace().workspaceId(),
                owner.workspace().cwdRelative(), result.scope())
                : null;
        SummaryEntry candidate = negotiated
                ? ManagedGitHubPrPreviewCache.createEntry(
                observedLocalScope, result.scope(), validated.repositoryId(), validated.repositoryName(),
                validated.rows(), validated.heads(), validated.hasMore(),
                start, expires, observed, System.currentTimeMillis(), generation)
                : null;
        var handle = new Handle(owner, result.scope(), validated.repositoryId(), validated.repositoryName(),
                validated.heads(), expires, generation);
        synchronized (handles) {
            EpochTicket boundTicket = cache.bindCredentialGeneration(
                    ticketRef.get(), result.scope().credentialGeneration(), tokenTracker.observationSeq());
            ticketRef.set(boundTicket);
            long now = clock.getAsLong();
            long remaining = remaining(expires, deadline, now);
            if (pending.remove(generation) == null) {
                throw unavailable();
            }
            if (boundTicket != null && !cache.isEpochUnchanged(boundTicket)) {
                throw unavailable();
            }
            handles.values().removeIf(h -> h.expires() - now <= 0);
            Predicate<Handle> changed = h -> conflictsWithHandle(h, owner, result.scope(),
                    validated.repositoryId(), validated.repositoryName());
            if (handles.values().stream().anyMatch(h -> h.sequence() > generation && changed.test(h))
                    || (observedLocalScope != null && cache.hasNewerConflictingEntry(observedLocalScope,
                    validated.repositoryId(), validated.repositoryName(), generation, now))) {
                throw unavailable();
            }
            boolean scopeChanged = removeOlderConflicts(owner, result.scope(),
                    validated.repositoryId(), validated.repositoryName(), changed, generation);
            if (handles.size() >= 128 || handles.containsKey(id)) {
                if (observedLocalScope != null) {
                    cache.evictConflictingOlderEntries(observedLocalScope,
                            validated.repositoryId(), validated.repositoryName(), generation, now);
                }
                if (previewCacheActive && scopeChanged) {
                    cache.noteWorkspaceScopeChange(owner.tenant(), owner.workspace().workspaceId());
                }
                throw unavailable();
            }
            handles.put(id, handle);
            if (candidate != null) {
                cache.put(candidate, boundTicket, now);
            } else if (observedLocalScope != null) {
                cache.evictConflictingOlderEntries(observedLocalScope,
                        validated.repositoryId(), validated.repositoryName(), generation, now);
            }
            if (previewCacheActive && scopeChanged) {
                cache.noteWorkspaceScopeChange(owner.tenant(), owner.workspace().workspaceId());
            }
            return buildSummaryResponse(id, remaining, observed, validated.hasMore(), validated.rows(),
                    negotiated, false, 0L);
        }
    }

    private static Map<String, Object> buildSummaryResponse(String id, long remaining, long observed,
            boolean hasMore, List<Map<String, Object>> rows, boolean negotiated, boolean fromCache, long cachedAt) {
        Map<String, Object> response = new LinkedHashMap<>();
        response.put("kind", "preview");
        response.put("version", 1);
        response.put("previewId", id);
        response.put("remainingMs", remaining);
        response.put("observedAt", observed);
        if (negotiated) {
            response.put("fromCache", fromCache);
            if (fromCache) {
                response.put("cachedAt", cachedAt);
            }
        }
        response.put("hasMore", hasMore);
        response.put("rows", rows);
        return Collections.unmodifiableMap(response);
    }

    private Map<String, Object> checks(Handle handle, String id, Map<String, Object> worker,
            PreviewResult result, long deadline, long observed, EpochTicket ticket) {
        var github = result.github();
        synchronized (handles) {
            if ("previewChecks".equals(github.get("kind"))
                    && ((github.get("visibility") instanceof String visibility && !"PUBLIC".equals(visibility))
                    || (github.get("repositoryId") instanceof String repoId && !handle.repositoryId().equals(repoId))
                    || (github.get("repositoryName") instanceof String repoName
                    && !handle.repositoryName().equals(repoName)))) {
                throw new ProofInvalidatedException(handle.repositoryId(), handle.repositoryName());
            }
            if (!handle.scope().equals(result.scope())) {
                throw new ManagedAgentException(409, "workspace_file_scope_changed", "Workspace scope changed.");
            }
            EpochTicket boundTicket = cache.withCredentialGeneration(
                    ticket, handle.scope().credentialGeneration());
            if (handles.get(id) != handle || (boundTicket != null && !cache.isRotationEpochUnchanged(boundTicket))) {
                throw unavailable();
            }
            long remaining = remaining(handle.expires(), deadline, clock.getAsLong());
            if (github.size() == 2 && "previewIncomplete".equals(github.get("kind"))) {
                return Map.of("kind", "previewUnavailable", "version", 1, "reason", "incomplete", "previewId", id,
                        "remainingMs", remaining, "number", worker.get("number"), "headSha", worker.get("headSha"));
            }
            if (github.size() != 8 || !"previewChecks".equals(github.get("kind"))
                    || !"PUBLIC".equals(github.get("visibility"))
                    || !handle.repositoryId().equals(github.get("repositoryId"))
                    || !handle.repositoryName().equals(github.get("repositoryName"))
                    || !worker.get("number").equals(github.get("number"))
                    || !worker.get("headSha").equals(github.get("headSha"))
                    || !(github.get("ci") instanceof Map<?, ?> ci) || ci.size() != 2 || !"confirmed".equals(ci.get("state"))
                    || !Set.of("none", "passing", "pending", "failing").contains(ci.get("value"))) {
                throw unavailable();
            }
            return Map.of("kind", "previewChecks", "version", 1, "previewId", id, "remainingMs", remaining,
                    "observedAt", observed, "number", worker.get("number"), "headSha", worker.get("headSha"), "ci", ci);
        }
    }

    private static long remaining(long expires, long deadline, long now) {
        long remaining = TimeUnit.NANOSECONDS.toMillis(expires - now);
        if (remaining < 1 || deadline - now <= 0) {
            throw unavailable();
        }
        return remaining;
    }

    private static ManagedAgentException invalidRequest() {
        return new ManagedAgentException(400, "invalid_request", "Invalid GitHub preview request.");
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(409, "github_preview_unavailable", "GitHub preview is unavailable.");
    }

    private final class TokenTracker {
        private final String tenant;
        private final String workspaceId;
        private final AtomicBoolean seedUsed = new AtomicBoolean();
        final AtomicLong lastReadSeq;
        final Supplier<WorkspaceToken> supplier;

        TokenTracker(String tenant, String workspaceId, WorkspaceToken seededToken, long seedSeq) {
            this.tenant = tenant;
            this.workspaceId = workspaceId;
            this.lastReadSeq = new AtomicLong(seededToken != null ? seedSeq : -1L);
            this.supplier = () -> {
                if (seededToken != null && seedUsed.compareAndSet(false, true)) {
                    return seededToken;
                }
                return freshToken();
            };
        }

        WorkspaceToken freshToken() {
            WorkspaceToken token = credentials.workspaceToken(tenant, workspaceId);
            lastReadSeq.set(credentialObservationSequence.incrementAndGet());
            return token;
        }

        long observationSeq() {
            long seq = lastReadSeq.get();
            return seq >= 0 ? seq : credentialObservationSequence.incrementAndGet();
        }
    }
}
