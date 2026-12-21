package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceProvider;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerWorkspaceService;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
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
    private final RuntimeBrokerOperations service;
    private final SessionQueryStore store;
    private final WorkspaceRuntimeResolver workspaces;
    private final ChildWorkspaceProvider childWorkspaces;
    private final SshWorkspaceService ssh;
    private final PersonalWorkerWorkspaceService personalWorkspaces;
    private final RuntimeProvisioner primaryProvisioner;
    private final RuntimeBindingRepository extensionBindings;
    private final WorkspacePhysicalTransport extensionTransport;
    private final Executor extensionExecutor;
    private record ConfirmedDigests(String leaseId, Set<String> digests, long expiresAtNanos, long epoch) {
        boolean isLive(long nowNanos) {
            return expiresAtNanos - nowNanos > 0L;
        }
    }

    private final Set<String> retired = ConcurrentHashMap.newKeySet();
    private final ConcurrentHashMap<String, ConfirmedDigests> confirmedWorkerDigests = new ConcurrentHashMap<>();
    private final AtomicLong nextConfirmedDigestEpoch = new AtomicLong(1L);
    private static final int MAX_CONFIRMED_BINDINGS = 1024;
    private static final long CONFIRMED_DIGEST_TTL_NANOS = Duration.ofMinutes(5).toNanos();
    private static final int EXTENSION_UPLOAD_CONCURRENCY = 4;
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
        this(service, store, workspaces, childWorkspaces, ssh, null, primaryProvisioner,
                extensionBindings, extensionTransport, extensionExecutor);
    }

    public ManagedRuntimeCoordinator(RuntimeBrokerOperations service, SessionQueryStore store, WorkspaceRuntimeResolver workspaces,
            ChildWorkspaceProvider childWorkspaces,
            SshWorkspaceService ssh, PersonalWorkerWorkspaceService personalWorkspaces,
            RuntimeProvisioner primaryProvisioner, RuntimeBindingRepository extensionBindings,
            WorkspacePhysicalTransport extensionTransport, Executor extensionExecutor) {
        this.service = service;
        this.store = store;
        this.workspaces = workspaces;
        this.childWorkspaces = childWorkspaces;
        this.ssh = ssh;
        this.personalWorkspaces = personalWorkspaces;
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
                    return CompletableFuture.completedFuture(new Capabilities(resolved.scope(),
                            new WorkspaceContext(resolved.binding().getCwdRelative(), Long.toString(resolved.binding().getContextRevision()))));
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
        List<ManagedExtensionPackages.Pin> parsedPins = new ArrayList<>(selected.size());
        Set<String> allDigests = new LinkedHashSet<>();
        for (var pin : selected) {
            var parsed = new ManagedExtensionPackages.Pin((String) pin.get("extensionId"),
                    ((Number) pin.get("packageRevision")).longValue(), (String) pin.get("packageDigest"),
                    pin.get("settingsRevision") == null ? null : ((Number) pin.get("settingsRevision")).longValue());
            parsedPins.add(parsed);
            allDigests.add(parsed.packageDigest());
        }
        String bindingKey = extensionCacheKey(binding);
        String leaseId = binding.getLease() == null ? null : binding.getLease().getLeaseId();
        Set<String> cachedDigests = liveConfirmedDigests(bindingKey);
        List<String> unconfirmedDigests = allDigests.stream()
                .filter(digest -> !cachedDigests.contains(digest)).toList();
        CompletionStage<Set<String>> probedStage;
        if (unconfirmedDigests.isEmpty()) {
            probedStage = CompletableFuture.completedFuture(Set.copyOf(allDigests));
        } else {
            try {
                var activeBinding = requireExtensionBinding(tenant, session, binding);
                var rawProbe = extensionTransport.probeExtensionPackages(activeBinding, unconfirmedDigests, false);
                probedStage = (rawProbe == null ? CompletableFuture.<Set<String>>completedFuture(Set.of()) : rawProbe)
                        .handle((found, error) -> {
                            Set<String> present = new LinkedHashSet<>(cachedDigests);
                            if (error == null && found != null) {
                                present.addAll(found);
                                recordConfirmedDigests(bindingKey, leaseId, found);
                            }
                            return Collections.unmodifiableSet(present);
                        });
            } catch (RuntimeException error) {
                return CompletableFuture.failedFuture(error);
            }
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

    private CompletionStage<Void> prepareExtension(ExtensionPackages packages, RuntimeBindingRecord binding,
            ManagedExtensionPackages.Pin parsed,
            Map<String, Map<String, String>> settings, Map<String, Object> manifests, String bindingKey, String leaseId) {
        String tenant = binding.getRequest().getScope().getTenantId();
        String workspace = binding.getRequest().getScope().getWorkspaceId();
        try {
            var resolved = packages.resolvePin(tenant, workspace, parsed);
            try {
                putManifestMetadata(manifests, parsed.extensionId(), resolved.descriptor().manifest());
                return extensionTransport.installExtensionPackage(binding, parsed.packageDigest(), resolved.archive())
                        .whenComplete((ignored, error) -> resolved.close())
                        .thenAccept(ignored -> {
                            recordConfirmedDigests(bindingKey, leaseId, Set.of(parsed.packageDigest()));
                            settings.put(parsed.extensionId(), resolved.settings());
                        });
            } catch (RuntimeException error) {
                resolved.close();
                return CompletableFuture.failedFuture(error);
            }
        } catch (IOException | RuntimeException error) {
            return CompletableFuture.failedFuture(error);
        }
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
        return service.warm(sessionId).thenApply(ignored -> null);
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

    @Override
    public boolean supportsWorkspaceClose(ContextBinding binding) {
        if (binding != null
                && personalWorkspaces != null
                && personalWorkspaces.isPersonalBinding(binding)) {
            return personalWorkspaces.enabled();
        }
        if (binding != null && ssh != null && ssh.runtimeStorage(binding) != null) {
            ssh.node(ssh.runtimeStorage(binding).nodeId());
            return true;
        }
        return !RuntimeProviderKinds.SSH_PROCESS
                .equals(primaryProvisioner.kind()) && primaryProvisioner.supportsDrainedStop();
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
