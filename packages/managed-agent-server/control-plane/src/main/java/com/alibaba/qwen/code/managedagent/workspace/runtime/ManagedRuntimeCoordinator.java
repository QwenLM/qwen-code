package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceProvider;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

public final class ManagedRuntimeCoordinator implements RuntimeWarmer {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedRuntimeCoordinator.class);
    private final RuntimeBrokerOperations service;
    private final SessionQueryStore store;
    private final WorkspaceRuntimeResolver workspaces;
    private final ChildWorkspaceProvider childWorkspaces;
    private final SshWorkspaceService ssh;
    private final RuntimeProvisioner primaryProvisioner;
    private final RuntimeBindingRepository extensionBindings;
    private final WorkspacePhysicalTransport extensionTransport;
    private final Executor extensionExecutor;
    private volatile ExtensionPackages extensionPackages;
    private volatile ManagedSessionSkills sessionSkills;
    private record ConfirmedDigests(String leaseId, Set<String> digests, long expiresAtNanos, long epoch) {
        boolean isLive(long nowNanos) {
            return expiresAtNanos - nowNanos > 0L;
        }
    }

    private final Set<String> retired = ConcurrentHashMap.newKeySet();
    private final ConcurrentHashMap<String, ConfirmedDigests> confirmedWorkerDigests = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, CompletableFuture<Void>> inFlightUploads = new ConcurrentHashMap<>();
    private final AtomicLong nextConfirmedDigestEpoch = new AtomicLong(1L);
    private static final int MAX_CONFIRMED_BINDINGS = 1024;
    private static final long CONFIRMED_DIGEST_TTL_NANOS = Duration.ofMinutes(5).toNanos();
    private static final int EXTENSION_UPLOAD_CONCURRENCY = 4;
    private static final int PREWARM_STORAGE_BINDING_SCAN_LIMIT = 8;
    private static final Set<String> LIFECYCLE_FENCED = Set.of("CLOSING", "CLOSED", "ARCHIVING", "ARCHIVED", "DELETING", "DELETED");

    public ManagedRuntimeCoordinator(RuntimeBrokerOperations service, SessionQueryStore store, WorkspaceRuntimeResolver workspaces,
            ChildWorkspaceProvider childWorkspaces,
            SshWorkspaceService ssh, RuntimeProvisioner primaryProvisioner, RuntimeBindingRepository extensionBindings,
            WorkspacePhysicalTransport extensionTransport) {
        this(service, store, workspaces, childWorkspaces, ssh, primaryProvisioner, extensionBindings, extensionTransport,
                Runnable::run);
    }

    public ManagedRuntimeCoordinator(RuntimeBrokerOperations service, SessionQueryStore store, WorkspaceRuntimeResolver workspaces,
            ChildWorkspaceProvider childWorkspaces,
            SshWorkspaceService ssh, RuntimeProvisioner primaryProvisioner, RuntimeBindingRepository extensionBindings,
            WorkspacePhysicalTransport extensionTransport, Executor extensionExecutor) {
        this.service = service;
        this.store = store;
        this.workspaces = workspaces;
        this.childWorkspaces = childWorkspaces;
        this.ssh = ssh;
        this.primaryProvisioner = primaryProvisioner;
        this.extensionBindings = extensionBindings;
        this.extensionTransport = extensionTransport;
        this.extensionExecutor = extensionExecutor == null ? Runnable::run : extensionExecutor;
    }

    public static HarnessSessionResolver resolver(SessionQueryStore store, WorkspaceRuntimeResolver workspaces,
            ManagedAgentSettings properties, String workspaceId, String workspaceCwd,
            WorkspaceExecutionStore workspaceExecutionStore) {
        var broker = properties.getRuntimeBroker();
        return new HarnessSessionResolver() {
            @Override
            public CompletionStage<RuntimeScope> resolve(String sessionId) {
                return resolveScope(sessionId, false, null);
            }

            @Override
            public CompletionStage<RuntimeScope> resolve(String sessionId,
                    RuntimeLifecycleAuthority authority) {
                return resolveScope(sessionId, false, authority);
            }

            @Override
            public CompletionStage<RuntimeScope> resolveAdmission(
                    String sessionId) {
                return resolveScope(sessionId, true, null);
            }

            @Override
            public CompletionStage<RuntimeScope> resolveAdmission(
                    String sessionId, RuntimeLifecycleAuthority authority) {
                return resolveScope(sessionId, true, authority);
            }

            @Override
            public CompletionStage<String> resolveTenant(String sessionId) {
                return store.findSessionById(sessionId)
                        .map(session -> CompletableFuture.completedFuture(
                                session.tenantId()))
                        .orElseGet(() -> CompletableFuture.failedFuture(
                                new IllegalArgumentException(
                                        "Session is not owned by this"
                                                + " service")));
            }

            @Override
            public CompletionStage<RuntimeScope> resolveExternalWorkspaceAdmission(
                    String tenantId, String workspaceId, long workspaceGeneration, String actorId) {
                if (workspaces == null) {
                    return CompletableFuture.failedFuture(new RuntimeBrokerException(409,
                            "workspace_unavailable",
                            "Hosted Workspace execution is not available.", false));
                }
                try {
                    return CompletableFuture.completedFuture(
                            workspaces.resolveExternalWorkspace(
                                    tenantId, workspaceId, workspaceGeneration, actorId));
                } catch (RuntimeException failure) {
                    return CompletableFuture.failedFuture(failure);
                }
            }

            @Override
            public CompletionStage<Capabilities> resolveCapabilities(String sessionId, RuntimeLifecycleAuthority authority) {
                SessionRecord session = store.findSessionById(sessionId).orElse(null);
                if (session != null && session.workspace() != null && workspaces != null) {
                    var resolved = workspaces.resolve(sessionId, authority);
                    String cwd = resolved.binding().getCwdRelative();
                    return CompletableFuture.completedFuture(new Capabilities(resolved.scope(),
                            new WorkspaceContext(cwd, Long.toString(resolved.binding().getContextRevision()),
                                    store.projectRelative(session.tenantId(), cwd)),
                            resolved.grepSupported()));
                }
                return HarnessSessionResolver.super.resolveCapabilities(sessionId, authority);
            }

            private CompletionStage<RuntimeScope> resolveScope(
                    String sessionId, boolean admission,
                    RuntimeLifecycleAuthority authority) {
                SessionRecord session = store.findSessionById(sessionId)
                        .orElse(null);
                if (session == null) {
                    CompletableFuture<RuntimeScope> failed =
                            new CompletableFuture<>();
                    failed.completeExceptionally(new IllegalArgumentException(
                            "Session is not owned by this service"));
                    return failed;
                }
                if (session.workspace() != null) {
                    if (workspaces != null) {
                        if (admission && authority == null) {
                            workspaceExecutionStore.requireExternalExecution(session.workspace());
                        }
                        return CompletableFuture.completedFuture(workspaces.resolve(sessionId, authority).scope());
                    }
                    return CompletableFuture.failedFuture(
                            new RuntimeBrokerException(409,
                                    "workspace_unavailable",
                                    "Hosted Workspace execution is not available.",
                                    false));
                }
                if (RuntimeProviderKinds.SSH_PROCESS
                        .equals(broker.getProvisioner())) {
                    return CompletableFuture.failedFuture(
                            WorkspaceExecutionStore.unavailable());
                }
                // The durable row is the admission fence for closing/closed,
                // archived and deleted Sessions: unlike the in-process
                // retired set it survives restarts and never accumulates in
                // memory. Only the admission resolve fences: release and the
                // unknown-outcome reconcile run after a close and must still
                // resolve the scope to settle the binding.
                if (admission && LIFECYCLE_FENCED.contains(session.status())) {
                    return CompletableFuture.failedFuture(
                            new RuntimeBrokerException(409,
                                    "runtime_broker_session_closed",
                                    "Harness Session is closed.", false));
                }
                return CompletableFuture.completedFuture(new RuntimeScope(
                        session.tenantId(), workspaceId,
                        broker.getWorkspaceGeneration(),
                        workspaceCwd,
                        properties.getHarness().getCapabilityDigest(),
                        broker.getIsolationClass()));
            }
        };
    }

    @Override
    public boolean isEnabled() {
        return true;
    }

    public void configureExtensions(ExtensionPackages packages) {
        configureExtensions(packages, null);
    }

    public void configureExtensions(ExtensionPackages packages, ManagedSessionSkills sessionSkills) {
        this.extensionPackages = packages;
        this.sessionSkills = sessionSkills;
        extensionTransport.configureExtensionPreparation(new WorkspacePhysicalTransport.ExtensionPreparation() {
            @Override
            public CompletionStage<Map<String, Object>> prepare(
                    RuntimeBindingRecord binding, String sessionId, Map<String, Object> operation) {
                return prepareExtensions(packages, binding, sessionId, operation);
            }

            @Override
            public boolean invalidateConfirmedDigests(String leaseId) {
                return clearConfirmedDigestsForLease(leaseId, Long.MAX_VALUE);
            }

            @Override
            public long confirmedDigestsEpoch(String leaseId) {
                return liveConfirmedDigestsEpoch(leaseId);
            }

            @Override
            public boolean invalidateConfirmedDigests(String leaseId, long expectedEpoch) {
                if (expectedEpoch <= 0L) {
                    return false;
                }
                clearConfirmedDigestsForLease(leaseId, expectedEpoch);
                return true;
            }
        });
    }

    private CompletionStage<Map<String, Object>> prepareExtensions(
            ExtensionPackages packages, RuntimeBindingRecord binding, String sessionId, Map<String, Object> operation) {
        String tenant = binding.getRequest().getScope().getTenantId();
        SessionRecord session;
        try {
            session = store.requireSession(tenant, sessionId);
        } catch (RuntimeException error) {
            return CompletableFuture.failedFuture(error);
        }
        @SuppressWarnings("unchecked")
        var selected = (List<Map<String, Object>>) operation.get("extensions");
        List<ManagedExtensionPackages.Pin> parsedPins = parseExtensionPins(selected);
        Set<String> allDigests = new LinkedHashSet<>();
        for (var parsed : parsedPins) {
            allDigests.add(parsed.packageDigest());
        }
        String bindingKey = extensionCacheKey(binding);
        String leaseId = binding.getLease() == null ? null : binding.getLease().getLeaseId();
        Set<String> cachedDigests = liveConfirmedDigests(bindingKey);
        Map<String, CompletableFuture<Void>> inFlightForSession = new LinkedHashMap<>();
        List<String> unconfirmedDigests = new ArrayList<>();
        for (String digest : allDigests) {
            if (cachedDigests.contains(digest)) {
                continue;
            }
            CompletableFuture<Void> running = bindingKey == null ? null : inFlightUploads.get(uploadKey(bindingKey, digest));
            if (running != null) {
                inFlightForSession.put(digest, running);
            } else {
                unconfirmedDigests.add(digest);
            }
        }
        CompletionStage<Set<String>> probedStage;
        if (unconfirmedDigests.isEmpty() && inFlightForSession.isEmpty()) {
            probedStage = CompletableFuture.completedFuture(Set.copyOf(allDigests));
        } else {
            RuntimeBindingRecord activeBinding;
            try {
                activeBinding = requireExtensionBinding(tenant, session, binding);
            } catch (RuntimeException error) {
                return CompletableFuture.failedFuture(error);
            }
            CompletionStage<Set<String>> probeOnly;
            if (unconfirmedDigests.isEmpty()) {
                probeOnly = CompletableFuture.completedFuture(Set.of());
            } else {
                try {
                    var rawProbe = extensionTransport.probeExtensionPackages(activeBinding, unconfirmedDigests, false);
                    probeOnly = (rawProbe == null ? CompletableFuture.<Set<String>>completedFuture(Set.of()) : rawProbe)
                            .handle((found, error) -> {
                                if (error == null && found != null && !found.isEmpty()) {
                                    recordConfirmedDigests(bindingKey, leaseId, found);
                                    return found;
                                }
                                return Set.<String>of();
                            });
                } catch (RuntimeException error) {
                    return CompletableFuture.failedFuture(error);
                }
            }
            CompletionStage<Set<String>> joinedInFlight = awaitInFlightDigests(inFlightForSession);
            probedStage = probeOnly.thenCombine(joinedInFlight, (probed, uploaded) -> {
                Set<String> present = new LinkedHashSet<>(cachedDigests);
                present.addAll(probed);
                present.addAll(uploaded);
                return Collections.unmodifiableSet(present);
            });
        }
        return probedStage.thenComposeAsync(presentDigests -> {
            boolean externalChildren = session.publicChildAgentsVersion() == 1
                    && store.hasExternalPackageChildAdmission(tenant, sessionId);
            RuntimeBindingRecord verifiedBinding = null;
            Optional<List<String>> childServers;
            if (externalChildren) {
                if (!WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(binding.getRequest())
                        || !HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                        || !workspaces.matchesExternalPackageWorkspace(session, binding.getRequest().getScope())) {
                    throw WorkspaceExecutionStore.unavailable();
                }
                verifiedBinding = requireExtensionBinding(tenant, session, binding);
                childServers = store.externalPackageChildMcpServers(session, binding, selected);
            } else {
                childServers = Optional.empty();
            }
            Map<String, Map<String, String>> settings = Collections.synchronizedMap(new LinkedHashMap<>());
            Map<String, Object> manifests = Collections.synchronizedMap(new LinkedHashMap<>());
            List<ManagedExtensionPackages.Pin> presentPins = new ArrayList<>();
            List<ManagedExtensionPackages.Pin> toUpload = new ArrayList<>();
            for (var parsed : parsedPins) {
                if (presentDigests.contains(parsed.packageDigest())) {
                    presentPins.add(parsed);
                } else {
                    toUpload.add(parsed);
                }
            }
            if (!presentPins.isEmpty()) {
                String workspaceId = binding.getRequest().getScope().getWorkspaceId();
                try {
                    Map<String, ExtensionPackages.PinMetadata> resolvedBatch = presentPins.size() == 1
                            ? null : packages.resolvePinMetadataBatch(tenant, workspaceId, presentPins);
                    for (var parsed : presentPins) {
                        var meta = resolvedBatch != null ? resolvedBatch.get(parsed.extensionId()) : null;
                        if (meta == null) {
                            meta = packages.resolvePinMetadata(tenant, workspaceId, parsed);
                        }
                        if (meta == null) {
                            // Fallback for mocked ExtensionPackages without resolvePinMetadata stub.
                            toUpload.add(parsed);
                            continue;
                        }
                        putManifestMetadata(manifests, parsed.extensionId(), meta.descriptor().manifest());
                        settings.put(parsed.extensionId(), meta.settings());
                    }
                } catch (IOException error) {
                    return CompletableFuture.failedFuture(error);
                }
            }
            RuntimeBindingRecord uploadBinding = toUpload.isEmpty()
                    ? null : (verifiedBinding != null ? verifiedBinding : requireExtensionBinding(tenant, session, binding));
            CompletableFuture<Void> delivery = uploadExtensionsBounded(
                    packages, uploadBinding, toUpload, settings, manifests, bindingKey, leaseId);
            return delivery.thenApplyAsync(ignored -> {
                if (uploadBinding != null) {
                    var current = extensionBindings.findById(binding.getBindingId());
                    if (current == null || current.getGeneration() != uploadBinding.getGeneration()
                            || !current.getRequest().equals(uploadBinding.getRequest())
                            || !Objects.equals(current.getProvisionSeed(), uploadBinding.getProvisionSeed())
                            || current.getState() != RuntimeBindingRecord.State.READY
                            || current.isDrainRequested()
                            || !sameExtensionLease(current.getLease(), uploadBinding.getLease())) {
                        throw WorkspaceExecutionStore.unavailable();
                    }
                }
                Map<String, Object> orderedSettings = new LinkedHashMap<>();
                Map<String, Object> orderedManifests = new LinkedHashMap<>();
                for (var parsed : parsedPins) {
                    orderedSettings.put(parsed.extensionId(), settings.get(parsed.extensionId()));
                    orderedManifests.put(parsed.extensionId(), manifests.get(parsed.extensionId()));
                }
                Map<String, Object> prepared = new LinkedHashMap<>(operation);
                prepared.put("settings", orderedSettings);
                prepared.put("packageManifests", orderedManifests);
                prepared.put("toolProfile", session.toolProfile());
                prepared.remove("externalPackageChildren");
                prepared.remove("externalPackageChildMcpServers");
                if (externalChildren) {
                    if (!workspaces.matchesExternalPackageWorkspace(session, binding.getRequest().getScope())) {
                        throw WorkspaceExecutionStore.unavailable();
                    }
                    prepared.put("externalPackageChildren", true);
                    childServers.ifPresent(servers -> prepared.put("externalPackageChildMcpServers", servers));
                }
                return prepared;
            }, extensionExecutor);
        }, extensionExecutor);
    }

    private CompletableFuture<Void> uploadExtensionsBounded(ExtensionPackages packages, RuntimeBindingRecord binding,
            List<ManagedExtensionPackages.Pin> toUpload,
            Map<String, Map<String, String>> settings, Map<String, Object> manifests, String bindingKey, String leaseId) {
        if (toUpload.isEmpty()) {
            return CompletableFuture.completedFuture(null);
        }
        AtomicInteger nextIndex = new AtomicInteger(0);
        AtomicBoolean failed = new AtomicBoolean(false);
        int workers = Math.min(EXTENSION_UPLOAD_CONCURRENCY, toUpload.size());
        CompletableFuture<?>[] chains = new CompletableFuture<?>[workers];
        for (int i = 0; i < workers; i++) {
            chains[i] = CompletableFuture.completedFuture(null).thenComposeAsync(ignored -> runNextExtensionUpload(
                    packages, binding, toUpload, nextIndex, failed, settings, manifests, bindingKey, leaseId),
                    extensionExecutor);
        }
        return CompletableFuture.allOf(chains);
    }

    private CompletableFuture<Void> runNextExtensionUpload(ExtensionPackages packages, RuntimeBindingRecord binding,
            List<ManagedExtensionPackages.Pin> toUpload, AtomicInteger nextIndex,
            AtomicBoolean failed, Map<String, Map<String, String>> settings,
            Map<String, Object> manifests, String bindingKey, String leaseId) {
        if (failed.get()) {
            return CompletableFuture.completedFuture(null);
        }
        int index = nextIndex.getAndIncrement();
        if (index >= toUpload.size()) {
            return CompletableFuture.completedFuture(null);
        }
        return prepareExtension(packages, binding, toUpload.get(index), settings, manifests, bindingKey, leaseId)
                .toCompletableFuture()
                .whenComplete((ignored, error) -> {
                    if (error != null) {
                        failed.set(true);
                    }
                })
                .thenComposeAsync(ignored -> runNextExtensionUpload(
                        packages, binding, toUpload, nextIndex, failed, settings, manifests, bindingKey, leaseId),
                        extensionExecutor);
    }

    private static String extensionCacheKey(RuntimeBindingRecord binding) {
        if (binding == null || binding.getLease() == null) {
            return null;
        }
        RuntimeLease lease = binding.getLease();
        return binding.getBindingId() + ":" + binding.getGeneration() + ":"
                + lease.getRuntimeInstanceId() + ":" + lease.getLeaseId() + ":" + lease.getEpoch();
    }

    /** Records extension digests already verified present on a prewarmed worker binding. */
    @Override
    public void recordPrewarmedDigests(RuntimeBindingRecord binding, Collection<String> digests) {
        String leaseId = binding == null || binding.getLease() == null ? null : binding.getLease().getLeaseId();
        recordConfirmedDigests(extensionCacheKey(binding), leaseId, digests);
    }

    @Override
    public CompletionStage<Set<String>> prewarmExtensionPackages(
            RuntimeBindingRecord binding, Collection<ManagedExtensionPackages.Pin> pins) {
        ExtensionPackages packages = this.extensionPackages;
        if (packages == null || pins == null || pins.isEmpty()) {
            return CompletableFuture.completedFuture(Set.of());
        }
        RuntimeBindingRecord activeBinding = resolvePrewarmBinding(binding);
        if (activeBinding == null) {
            return CompletableFuture.completedFuture(Set.of());
        }
        Map<String, ManagedExtensionPackages.Pin> uniquePins = new LinkedHashMap<>();
        for (ManagedExtensionPackages.Pin pin : pins) {
            if (pin != null && pin.packageDigest() != null && !pin.packageDigest().isBlank()) {
                uniquePins.putIfAbsent(pin.packageDigest(), pin);
            }
        }
        if (uniquePins.isEmpty()) {
            return CompletableFuture.completedFuture(Set.of());
        }
        String bindingKey = extensionCacheKey(activeBinding);
        String leaseId = activeBinding.getLease().getLeaseId();
        Set<String> cached = liveConfirmedDigests(bindingKey);
        Map<String, CompletableFuture<Void>> inFlight = new LinkedHashMap<>();
        List<String> toProbe = new ArrayList<>();
        for (String digest : uniquePins.keySet()) {
            if (cached.contains(digest)) {
                continue;
            }
            CompletableFuture<Void> running = bindingKey == null ? null : inFlightUploads.get(uploadKey(bindingKey, digest));
            if (running != null) {
                inFlight.put(digest, running);
            } else {
                toProbe.add(digest);
            }
        }
        if (toProbe.isEmpty() && inFlight.isEmpty()) {
            return CompletableFuture.completedFuture(Set.copyOf(uniquePins.keySet()));
        }
        CompletionStage<Set<String>> probeStage;
        if (toProbe.isEmpty()) {
            probeStage = CompletableFuture.completedFuture(Set.of());
        } else {
            try {
                var rawProbe = extensionTransport.probeExtensionPackages(activeBinding, toProbe, true);
                probeStage = (rawProbe == null ? CompletableFuture.<Set<String>>completedFuture(Set.of()) : rawProbe)
                        .handle((found, error) -> {
                            if (error == null && found != null && !found.isEmpty()) {
                                recordConfirmedDigests(bindingKey, leaseId, found);
                                return found;
                            }
                            return Set.<String>of();
                        });
            } catch (RuntimeException error) {
                LOG.debug("Extension package prewarm probe failed binding={}", activeBinding.getBindingId(), error);
                probeStage = CompletableFuture.completedFuture(Set.of());
            }
        }
        CompletionStage<Set<String>> joinedInFlight = awaitInFlightDigests(inFlight);
        return probeStage.thenCombineAsync(joinedInFlight, (probed, uploadedInFlight) -> {
            Set<String> confirmed = Collections.synchronizedSet(new LinkedHashSet<>());
            for (String digest : uniquePins.keySet()) {
                if (cached.contains(digest) || probed.contains(digest) || uploadedInFlight.contains(digest)) {
                    confirmed.add(digest);
                }
            }
            List<ManagedExtensionPackages.Pin> missing = new ArrayList<>();
            for (var entry : uniquePins.entrySet()) {
                if (!confirmed.contains(entry.getKey())) {
                    missing.add(entry.getValue());
                }
            }
            if (missing.isEmpty()) {
                return CompletableFuture.completedFuture(Set.copyOf(confirmed));
            }
            return uploadPrewarmBounded(packages, activeBinding, missing, confirmed, bindingKey, leaseId)
                    .thenApply(ignored -> Set.copyOf(confirmed));
        }, extensionExecutor).thenCompose(stage -> stage);
    }

    @Override
    public void prewarmReadyWorkspaceExtensions(
            String tenantId, String sessionId, Collection<ManagedExtensionPackages.Pin> pins) {
        if (extensionPackages == null || extensionBindings == null
                || tenantId == null || sessionId == null || pins == null || pins.isEmpty()) {
            return;
        }
        List<ManagedExtensionPackages.Pin> snapshot = List.copyOf(pins);
        extensionExecutor.execute(() -> {
            try {
                SessionRecord session = store.findSession(tenantId, sessionId).orElse(null);
                if (session == null || session.workspace() == null || LIFECYCLE_FENCED.contains(session.status())) {
                    return;
                }
                List<RuntimeBindingRecord> candidates = extensionBindings.findActiveByStorage(
                        tenantId, session.workspace().getStorageId(), null, PREWARM_STORAGE_BINDING_SCAN_LIMIT);
                if (candidates == null || candidates.isEmpty()) {
                    return;
                }
                for (RuntimeBindingRecord candidate : candidates) {
                    if (matchesReadyPrewarmBinding(session, candidate)) {
                        prewarmExtensionPackages(candidate, snapshot).whenComplete((ignored, error) -> {
                            if (error != null) {
                                LOG.debug("Ready workspace extension prewarm failed tenant={} session={} binding={}",
                                        tenantId, sessionId, candidate.getBindingId(), error);
                            }
                        });
                        return;
                    }
                }
            } catch (RuntimeException error) {
                LOG.debug("Ready workspace extension prewarm skipped tenant={} session={}", tenantId, sessionId, error);
            }
        });
    }

    @Override
    public void invalidateConfirmedDigests(String leaseId) {
        clearConfirmedDigestsForLease(leaseId, Long.MAX_VALUE);
    }

    private long liveConfirmedDigestsEpoch(String leaseId) {
        if (leaseId == null || confirmedWorkerDigests.isEmpty()) {
            return 0L;
        }
        long nowNanos = System.nanoTime();
        long maxEpoch = 0L;
        for (ConfirmedDigests value : confirmedWorkerDigests.values()) {
            if (leaseId.equals(value.leaseId()) && value.isLive(nowNanos) && !value.digests().isEmpty()
                    && value.epoch() > maxEpoch) {
                maxEpoch = value.epoch();
            }
        }
        return maxEpoch;
    }

    private Set<String> liveConfirmedDigests(String bindingKey) {
        if (bindingKey == null) {
            return Set.of();
        }
        ConfirmedDigests entry = confirmedWorkerDigests.get(bindingKey);
        if (entry == null) {
            return Set.of();
        }
        if (!entry.isLive(System.nanoTime())) {
            confirmedWorkerDigests.remove(bindingKey, entry);
            return Set.of();
        }
        return entry.digests();
    }

    private boolean clearConfirmedDigestsForLease(String leaseId, long maxEpochInclusive) {
        if (leaseId == null || confirmedWorkerDigests.isEmpty()) {
            return false;
        }
        long nowNanos = System.nanoTime();
        AtomicBoolean removedLive = new AtomicBoolean(false);
        confirmedWorkerDigests.entrySet().removeIf(entry -> {
            ConfirmedDigests value = entry.getValue();
            if (!leaseId.equals(value.leaseId())) {
                return false;
            }
            if (value.epoch() > maxEpochInclusive) {
                return false;
            }
            if (value.isLive(nowNanos) && !value.digests().isEmpty()) {
                removedLive.set(true);
            }
            return true;
        });
        return removedLive.get();
    }

    private void recordConfirmedDigests(String bindingKey, String leaseId, Collection<String> digests) {
        if (bindingKey == null || leaseId == null || digests == null || digests.isEmpty()) {
            return;
        }
        long nowNanos = System.nanoTime();
        long expiresAtNanos = nowNanos + CONFIRMED_DIGEST_TTL_NANOS;
        if (confirmedWorkerDigests.size() >= MAX_CONFIRMED_BINDINGS && !confirmedWorkerDigests.containsKey(bindingKey)) {
            confirmedWorkerDigests.entrySet().removeIf(entry -> !entry.getValue().isLive(nowNanos));
        }
        if (confirmedWorkerDigests.size() >= MAX_CONFIRMED_BINDINGS && !confirmedWorkerDigests.containsKey(bindingKey)) {
            int toRemove = MAX_CONFIRMED_BINDINGS / 4;
            var keys = confirmedWorkerDigests.keySet().iterator();
            while (toRemove > 0 && keys.hasNext()) {
                keys.next();
                keys.remove();
                toRemove--;
            }
        }
        confirmedWorkerDigests.compute(bindingKey, (ignored, existing) -> {
            boolean reuse = existing != null && existing.isLive(nowNanos);
            Set<String> target = reuse ? existing.digests() : ConcurrentHashMap.newKeySet();
            long epoch = reuse ? existing.epoch() : nextConfirmedDigestEpoch.getAndIncrement();
            target.addAll(digests);
            return new ConfirmedDigests(leaseId, target, expiresAtNanos, epoch);
        });
    }

    private static void putManifestMetadata(Map<String, Object> manifests, String extensionId,
            ManagedExtensionPackages.Manifest manifest) {
        Map<String, Object> metadata = new LinkedHashMap<>(Map.of(
                "schemaVersion", manifest.schemaVersion(), "compilerVersion", manifest.compilerVersion(),
                "name", manifest.name(), "version", manifest.version(),
                "target", Map.of("platform", manifest.target().platform(), "arch", manifest.target().arch()),
                "components", manifest.components()));
        if (manifest.sourceType() != null) {
            metadata.put("sourceType", manifest.sourceType());
            metadata.put("sourceRevision", manifest.sourceRevision());
        }
        manifests.put(extensionId, metadata);
    }

    private static String uploadKey(String bindingKey, String digest) {
        return bindingKey + ":" + digest;
    }

    private static List<ManagedExtensionPackages.Pin> parseExtensionPins(Object rawExtensions) {
        if (!(rawExtensions instanceof List<?> list) || list.isEmpty()) {
            return List.of();
        }
        List<ManagedExtensionPackages.Pin> parsedPins = new ArrayList<>(list.size());
        for (Object item : list) {
            if (!(item instanceof Map<?, ?> pin)) {
                continue;
            }
            Object extensionId = pin.get("extensionId");
            Object packageRevision = pin.get("packageRevision");
            Object packageDigest = pin.get("packageDigest");
            if (!(extensionId instanceof String id)
                    || !(packageRevision instanceof Number revision)
                    || !(packageDigest instanceof String digest)) {
                continue;
            }
            Object settingsRevision = pin.get("settingsRevision");
            parsedPins.add(new ManagedExtensionPackages.Pin(id, revision.longValue(), digest,
                    settingsRevision instanceof Number number ? number.longValue() : null));
        }
        return parsedPins;
    }

    private static CompletionStage<Set<String>> awaitInFlightDigests(
            Map<String, CompletableFuture<Void>> inFlight) {
        if (inFlight.isEmpty()) {
            return CompletableFuture.completedFuture(Set.of());
        }
        Set<String> succeeded = Collections.synchronizedSet(new LinkedHashSet<>());
        CompletableFuture<?>[] waits = new CompletableFuture<?>[inFlight.size()];
        int i = 0;
        for (var entry : inFlight.entrySet()) {
            String digest = entry.getKey();
            waits[i++] = entry.getValue().handle((ignored, error) -> {
                if (error == null) {
                    succeeded.add(digest);
                }
                return null;
            });
        }
        return CompletableFuture.allOf(waits).thenApply(ignored -> Collections.unmodifiableSet(succeeded));
    }

    private CompletableFuture<Void> uploadPrewarmBounded(ExtensionPackages packages, RuntimeBindingRecord binding,
            List<ManagedExtensionPackages.Pin> missing, Set<String> confirmed, String bindingKey, String leaseId) {
        AtomicInteger nextIndex = new AtomicInteger(0);
        int workers = Math.min(EXTENSION_UPLOAD_CONCURRENCY, missing.size());
        CompletableFuture<?>[] chains = new CompletableFuture<?>[workers];
        for (int i = 0; i < workers; i++) {
            chains[i] = CompletableFuture.completedFuture(null).thenComposeAsync(ignored -> runNextPrewarmUpload(
                    packages, binding, missing, nextIndex, confirmed, bindingKey, leaseId), extensionExecutor);
        }
        return CompletableFuture.allOf(chains);
    }

    private CompletableFuture<Void> runNextPrewarmUpload(ExtensionPackages packages, RuntimeBindingRecord binding,
            List<ManagedExtensionPackages.Pin> missing, AtomicInteger nextIndex,
            Set<String> confirmed, String bindingKey, String leaseId) {
        int index = nextIndex.getAndIncrement();
        if (index >= missing.size()) {
            return CompletableFuture.completedFuture(null);
        }
        if (resolvePrewarmBinding(binding) == null) {
            return CompletableFuture.completedFuture(null);
        }
        ManagedExtensionPackages.Pin pin = missing.get(index);
        return uploadArchiveForPrewarm(packages, binding, pin, bindingKey, leaseId)
                .toCompletableFuture()
                .handle((ignored, error) -> {
                    if (error == null) {
                        confirmed.add(pin.packageDigest());
                    } else {
                        LOG.debug("Prewarm extension archive upload failed binding={} extension={}",
                                binding.getBindingId(), pin.extensionId(), error);
                    }
                    return null;
                })
                .thenComposeAsync(ignored -> runNextPrewarmUpload(
                        packages, binding, missing, nextIndex, confirmed, bindingKey, leaseId),
                        extensionExecutor);
    }

    private CompletionStage<Void> uploadArchiveForPrewarm(ExtensionPackages packages, RuntimeBindingRecord binding,
            ManagedExtensionPackages.Pin parsed, String bindingKey, String leaseId) {
        if (liveConfirmedDigests(bindingKey).contains(parsed.packageDigest())) {
            return CompletableFuture.completedFuture(null);
        }
        String key = bindingKey == null ? null : uploadKey(bindingKey, parsed.packageDigest());
        CompletableFuture<Void> created = new CompletableFuture<>();
        if (key != null) {
            CompletableFuture<Void> existing = inFlightUploads.putIfAbsent(key, created);
            if (existing != null) {
                return existing.thenApply(ignored -> null);
            }
        }
        startArchiveUpload(packages, binding, parsed, null, null, bindingKey, leaseId, key, created);
        return created.thenApply(ignored -> null);
    }

    private CompletionStage<Void> prepareExtension(ExtensionPackages packages, RuntimeBindingRecord binding,
            ManagedExtensionPackages.Pin parsed,
            Map<String, Map<String, String>> settings, Map<String, Object> manifests, String bindingKey, String leaseId) {
        return prepareExtension(packages, binding, parsed, settings, manifests, bindingKey, leaseId, true);
    }

    private CompletionStage<Void> prepareExtension(ExtensionPackages packages, RuntimeBindingRecord binding,
            ManagedExtensionPackages.Pin parsed,
            Map<String, Map<String, String>> settings, Map<String, Object> manifests, String bindingKey, String leaseId,
            boolean allowJoin) {
        String key = bindingKey == null ? null : uploadKey(bindingKey, parsed.packageDigest());
        CompletableFuture<Void> created = new CompletableFuture<>();
        if (allowJoin && key != null) {
            CompletableFuture<Void> existing = inFlightUploads.putIfAbsent(key, created);
            if (existing != null) {
                return existing.handle((ignored, error) -> error == null)
                        .thenComposeAsync(uploaded -> {
                            if (uploaded) {
                                return populateMetadataAfterJoinedUpload(
                                        packages, binding, parsed, settings, manifests, bindingKey, leaseId);
                            }
                            return prepareExtension(
                                    packages, binding, parsed, settings, manifests, bindingKey, leaseId, false);
                        }, extensionExecutor);
            }
        }
        startArchiveUpload(packages, binding, parsed, settings, manifests, bindingKey, leaseId,
                allowJoin ? key : null, created);
        return created.thenApply(ignored -> null);
    }

    private CompletionStage<Void> populateMetadataAfterJoinedUpload(ExtensionPackages packages,
            RuntimeBindingRecord binding, ManagedExtensionPackages.Pin parsed,
            Map<String, Map<String, String>> settings, Map<String, Object> manifests,
            String bindingKey, String leaseId) {
        String tenant = binding.getRequest().getScope().getTenantId();
        String workspace = binding.getRequest().getScope().getWorkspaceId();
        try {
            ExtensionPackages.PinMetadata meta = packages.resolvePinMetadata(tenant, workspace, parsed);
            if (meta != null) {
                putManifestMetadata(manifests, parsed.extensionId(), meta.descriptor().manifest());
                settings.put(parsed.extensionId(), meta.settings());
                return CompletableFuture.completedFuture(null);
            }
            try (var resolved = packages.resolvePin(tenant, workspace, parsed)) {
                putManifestMetadata(manifests, parsed.extensionId(), resolved.descriptor().manifest());
                settings.put(parsed.extensionId(), resolved.settings());
                recordConfirmedDigests(bindingKey, leaseId, Set.of(parsed.packageDigest()));
                return CompletableFuture.completedFuture(null);
            }
        } catch (IOException | RuntimeException error) {
            return CompletableFuture.failedFuture(error);
        }
    }

    private void startArchiveUpload(ExtensionPackages packages, RuntimeBindingRecord binding,
            ManagedExtensionPackages.Pin parsed,
            Map<String, Map<String, String>> settings, Map<String, Object> manifests,
            String bindingKey, String leaseId, String uploadKey, CompletableFuture<Void> completion) {
        String tenant = binding.getRequest().getScope().getTenantId();
        String workspace = binding.getRequest().getScope().getWorkspaceId();
        try {
            var resolved = packages.resolvePin(tenant, workspace, parsed);
            try {
                if (manifests != null) {
                    putManifestMetadata(manifests, parsed.extensionId(), resolved.descriptor().manifest());
                }
                extensionTransport.installExtensionPackage(binding, parsed.packageDigest(), resolved.archive())
                        .whenComplete((ignored, error) -> {
                            Throwable closeError = null;
                            try {
                                resolved.close();
                            } catch (RuntimeException failure) {
                                closeError = failure;
                            }
                            if (error == null) {
                                recordConfirmedDigests(bindingKey, leaseId, Set.of(parsed.packageDigest()));
                                if (settings != null) {
                                    settings.put(parsed.extensionId(), resolved.settings());
                                }
                            }
                            if (uploadKey != null) {
                                inFlightUploads.remove(uploadKey, completion);
                            }
                            if (error != null) {
                                completion.completeExceptionally(error);
                            } else if (closeError != null) {
                                completion.completeExceptionally(closeError);
                            } else {
                                completion.complete(null);
                            }
                        });
            } catch (RuntimeException error) {
                try {
                    resolved.close();
                } finally {
                    if (uploadKey != null) {
                        inFlightUploads.remove(uploadKey, completion);
                    }
                    completion.completeExceptionally(error);
                }
            }
        } catch (IOException | RuntimeException error) {
            if (uploadKey != null) {
                inFlightUploads.remove(uploadKey, completion);
            }
            completion.completeExceptionally(error);
        }
    }

    private static boolean isPrewarmBindingCandidate(RuntimeBindingRecord binding) {
        return binding != null
                && binding.getState() == RuntimeBindingRecord.State.READY
                && !binding.isDrainRequested()
                && binding.getLease() != null
                && binding.getRequest() != null
                && binding.getRequest().getScope() != null
                && ManagedExtensionExecutionProfile.admits(binding.getRequest().getScope().getCapabilityDigest());
    }

    private RuntimeBindingRecord resolvePrewarmBinding(RuntimeBindingRecord expected) {
        if (!isPrewarmBindingCandidate(expected) || extensionBindings == null) {
            return null;
        }
        RuntimeBindingRecord current = extensionBindings.findById(expected.getBindingId());
        if (!isPrewarmBindingCandidate(current)
                || current.getGeneration() != expected.getGeneration()
                || !current.getRequest().equals(expected.getRequest())
                || !Objects.equals(current.getProvisionSeed(), expected.getProvisionSeed())
                || !sameExtensionLease(current.getLease(), expected.getLease())) {
            return null;
        }
        return current;
    }

    private static boolean matchesReadyPrewarmBinding(SessionRecord session, RuntimeBindingRecord candidate) {
        if (!isPrewarmBindingCandidate(candidate) || session.workspace() == null) {
            return false;
        }
        RuntimeScope scope = candidate.getRequest().getScope();
        if (!session.tenantId().equals(scope.getTenantId())
                || !session.workspace().getWorkspaceId().equals(scope.getWorkspaceId())
                || !Long.toString(session.workspace().getWorkspaceGeneration()).equals(scope.getWorkspaceGeneration())) {
            return false;
        }
        boolean sharedWorkspace = "workspace".equals(scope.getIsolationClass())
                && HarnessOwnership.sharesRuntimeSessions(candidate.getRequest());
        boolean sameSession = "session".equals(scope.getIsolationClass())
                && session.sessionId().equals(candidate.getRequest().getIsolationKey());
        return sharedWorkspace || sameSession;
    }

    private void triggerSessionExtensionPrewarm(String sessionId, RuntimeBindingRecord binding) {
        ManagedSessionSkills skills = this.sessionSkills;
        if (extensionPackages == null || skills == null || !isPrewarmBindingCandidate(binding)) {
            return;
        }
        extensionExecutor.execute(() -> {
            try {
                SessionRecord session = store.findSessionById(sessionId).orElse(null);
                if (session == null || session.workspace() == null || LIFECYCLE_FENCED.contains(session.status())) {
                    return;
                }
                Map<String, Object> initial = skills.initialSelection(session.tenantId(), sessionId);
                List<ManagedExtensionPackages.Pin> pins = initial == null
                        ? List.of() : parseExtensionPins(initial.get("extensions"));
                if (pins.isEmpty()) {
                    return;
                }
                prewarmExtensionPackages(binding, pins).whenComplete((ignored, error) -> {
                    if (error != null) {
                        LOG.debug("Session extension prewarm failed session={} binding={}",
                                sessionId, binding.getBindingId(), error);
                    }
                });
            } catch (RuntimeException error) {
                LOG.debug("Session extension prewarm skipped session={} binding={}",
                        sessionId, binding.getBindingId(), error);
            }
        });
    }

    private RuntimeBindingRecord requireExtensionBinding(String tenantId, SessionRecord session, RuntimeBindingRecord expected) {
        var binding = extensionBindings.findById(expected.getBindingId());
        // Content-addressed archives belong to the Worker cache. Workspace-shared
        // external Workers keep configuration and process owners per Harness Session;
        // installing the archive does not make the caller the sole Worker owner.
        boolean sharedExternalExecution = binding != null
                && WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(binding.getRequest())
                && HarnessOwnership.sharesRuntimeSessions(binding.getRequest());
        if (binding == null || binding.getGeneration() != expected.getGeneration()
                || !binding.getRequest().equals(expected.getRequest())
                || !Objects.equals(binding.getProvisionSeed(), expected.getProvisionSeed())
                || !sameExtensionLease(binding.getLease(), expected.getLease())
                || binding.getState() != RuntimeBindingRecord.State.READY
                || binding.isDrainRequested() || binding.getLease() == null || session.workspace() == null
                || !tenantId.equals(binding.getRequest().getScope().getTenantId())
                || !session.workspace().getWorkspaceId().equals(binding.getRequest().getScope().getWorkspaceId())
                || (!sharedExternalExecution
                        && (!"session".equals(binding.getRequest().getScope().getIsolationClass())
                                || !session.sessionId().equals(binding.getRequest().getIsolationKey())))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return binding;
    }

    private static boolean sameExtensionLease(RuntimeLease left, RuntimeLease right) {
        return left != null && right != null && left.getRuntimeInstanceId().equals(right.getRuntimeInstanceId())
                && left.getLeaseId().equals(right.getLeaseId()) && left.getEpoch() == right.getEpoch()
                && left.getEndpoint().equals(right.getEndpoint()) && left.getToken().equals(right.getToken());
    }

    @Override
    public CompletionStage<Void> warm(String sessionId) {
        if (retired.contains(sessionId)) {
            CompletableFuture<Void> failed = new CompletableFuture<>();
            failed.completeExceptionally(new RuntimeBrokerException(409,
                    "runtime_broker_session_closed",
                    "Harness Session is closed.", false));
            return failed;
        }
        return service.warm(sessionId).thenApply(binding -> {
            triggerSessionExtensionPrewarm(sessionId, binding);
            return null;
        });
    }

    @Override
    public boolean isWarm(String sessionId) {
        return !retired.contains(sessionId) && service.isWarm(sessionId);
    }

    @Override
    public CompletionStage<Void> drain(String sessionId) {
        // drain() runs while the row still reads CLOSING/DELETING; the
        // admission resolve fences every lifecycle status durably, so only
        // a vanished row needs the in-process entry.
        if (store.findSessionById(sessionId).isEmpty()) {
            retired.add(sessionId);
        }
        return CompletableFuture.completedFuture(null);
    }

    @Override
    public boolean supportsWorkspaceClose() {
        return service.supportsDrainedStop();
    }

    @Override
    public boolean supportsWorkspaceContextChange(ContextBinding binding) {
        if (RuntimeProviderKinds.SSH_PROCESS.equals(primaryProvisioner.kind())) {
            return supportsWorkspaceClose(binding);
        }
        return true;
    }

    /** Local placements of the primary provisioner share this close rule. */
    public boolean localWorkspaceCloseSupported() {
        return !RuntimeProviderKinds.SSH_PROCESS
                .equals(primaryProvisioner.kind()) && primaryProvisioner.supportsDrainedStop();
    }

    @Override
    public boolean supportsWorkspaceClose(ContextBinding binding) {
        if (binding != null && ssh != null && ssh.runtimeStorage(binding) != null) {
            ssh.node(ssh.runtimeStorage(binding).nodeId());
            return true;
        }
        return localWorkspaceCloseSupported();
    }

    @Override
    public void requestWorkspaceClose(String tenantId, String sessionId) {
        service.requestHarnessDrain(tenantId, sessionId);
    }

    @Override
    public CompletionStage<Void> closeWorkspace(String tenantId, String sessionId) {
        return service.drainHarnessSession(tenantId, sessionId);
    }

    @Override
    public CompletionStage<List<RuntimeDrainReceipt>> drainHarnessReceipts(String tenantId,
            String sessionId) {
        return service.drainHarnessReceipts(tenantId, sessionId);
    }

    @Override
    public CompletionStage<Void> drainWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return service.drainHarnessResources(tenantId, sessionId, authority, false);
    }

    @Override
    public CompletionStage<Void> prepareWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return service.prepareHarnessResources(tenantId, sessionId, authority);
    }

    @Override
    public CompletionStage<Void> recoverStoppedWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return service.drainHarnessResources(tenantId, sessionId, authority, true);
    }

    @Override
    public ChildWorkspaceProvider childWorkspaces() {
        return childWorkspaces;
    }

    @Override
    public void verifyWorkspaceCwdTarget(ContextBinding binding,
            String targetCwdRelative) {
        if (workspaces == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        workspaces.verifyInstallable(binding, targetCwdRelative);
    }
}
