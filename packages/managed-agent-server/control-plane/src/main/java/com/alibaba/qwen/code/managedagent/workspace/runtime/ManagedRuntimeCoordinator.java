package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceProvider;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

import java.io.IOException;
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
import java.util.concurrent.Semaphore;

public final class ManagedRuntimeCoordinator implements RuntimeWarmer {
    private final RuntimeBrokerOperations service;
    private final SessionQueryStore store;
    private final WorkspaceRuntimeResolver workspaces;
    private final ChildWorkspaceProvider childWorkspaces;
    private final SshWorkspaceService ssh;
    private final RuntimeProvisioner primaryProvisioner;
    private final RuntimeBindingRepository extensionBindings;
    private final WorkspacePhysicalTransport extensionTransport;
    private final Set<String> retired = ConcurrentHashMap.newKeySet();
    private final ConcurrentHashMap<String, Set<String>> confirmedWorkerDigests = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Boolean> cachedFetchCapabilities = new ConcurrentHashMap<>();
    private volatile ExtensionPackages configuredPackages;
    private static final int MAX_CONFIRMED_BINDINGS = 1024;
    private static final int EXTENSION_UPLOAD_CONCURRENCY = 4;
    private static final Set<String> LIFECYCLE_FENCED = Set.of("CLOSING", "CLOSED", "ARCHIVING", "ARCHIVED", "DELETING", "DELETED");

    public record ExtensionPrewarmReceipt(int totalPins, int cacheHits, int uploaded) {
    }
    public ManagedRuntimeCoordinator(RuntimeBrokerOperations service, SessionQueryStore store, WorkspaceRuntimeResolver workspaces,
            ChildWorkspaceProvider childWorkspaces,
            SshWorkspaceService ssh, RuntimeProvisioner primaryProvisioner, RuntimeBindingRepository extensionBindings,
            WorkspacePhysicalTransport extensionTransport) {
        this.service = service;
        this.store = store;
        this.workspaces = workspaces;
        this.childWorkspaces = childWorkspaces;
        this.ssh = ssh;
        this.primaryProvisioner = primaryProvisioner;
        this.extensionBindings = extensionBindings;
        this.extensionTransport = extensionTransport;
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
        this.configuredPackages = packages;
        extensionTransport.configureExtensionPreparation((binding, sessionId, operation) -> {
            String tenant = binding.getRequest().getScope().getTenantId();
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
            Set<String> cachedDigests = bindingKey == null ? Set.of()
                    : confirmedWorkerDigests.getOrDefault(bindingKey, Set.of());
            List<String> unconfirmedDigests = allDigests.stream()
                    .filter(digest -> !cachedDigests.contains(digest)).toList();
            CompletionStage<Set<String>> probedStage;
            if (unconfirmedDigests.isEmpty()) {
                probedStage = CompletableFuture.completedFuture(Set.copyOf(allDigests));
            } else {
                try {
                    var activeBinding = requireExtensionBinding(tenant, sessionId, binding);
                    var rawProbe = extensionTransport.probeExtensionPackages(activeBinding, unconfirmedDigests, false);
                    probedStage = (rawProbe == null ? CompletableFuture.<Set<String>>completedFuture(Set.of()) : rawProbe)
                            .handle((found, error) -> {
                                Set<String> present = new LinkedHashSet<>(cachedDigests);
                                if (error == null && found != null) {
                                    present.addAll(found);
                                    recordConfirmedDigests(bindingKey, found);
                                }
                                return Collections.unmodifiableSet(present);
                            });
                } catch (RuntimeException error) {
                    return CompletableFuture.failedFuture(error);
                }
            }
            return probedStage.thenCompose(presentDigests -> {
                boolean anyMissing = allDigests.stream().anyMatch(digest -> !presentDigests.contains(digest));
                CompletionStage<Boolean> capability = CompletableFuture.completedFuture(false);
                if (anyMissing && WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(binding.getRequest())
                        && packages.supportsSignedDownload()) {
                    Boolean cachedCapability = bindingKey == null ? null : cachedFetchCapabilities.get(bindingKey);
                    if (cachedCapability != null) {
                        capability = CompletableFuture.completedFuture(cachedCapability);
                    } else {
                        try {
                            var rawCap = extensionTransport.supportsExtensionFetch(requireExtensionBinding(tenant, sessionId, binding));
                            capability = (rawCap == null ? CompletableFuture.completedFuture(false) : rawCap)
                                    .whenComplete((supported, error) -> {
                                        if (error == null && supported != null && bindingKey != null) {
                                            if (cachedFetchCapabilities.size() >= MAX_CONFIRMED_BINDINGS) {
                                                cachedFetchCapabilities.clear();
                                            }
                                            cachedFetchCapabilities.put(bindingKey, supported);
                                        }
                                    });
                        } catch (RuntimeException error) {
                            return CompletableFuture.failedFuture(error);
                        }
                    }
                }
                return capability.thenCompose(fetch -> {
                    SessionRecord session = store.requireSession(tenant, sessionId);
                    boolean externalChildren = session.publicChildAgentsVersion() == 1
                            && store.hasExternalPackageChildAdmission(tenant, sessionId);
                    Optional<List<String>> childServers;
                    if (externalChildren) {
                        if (!WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(binding.getRequest())
                                || !HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                                || !workspaces.matchesExternalPackageWorkspace(session, binding.getRequest().getScope())) {
                            throw WorkspaceExecutionStore.unavailable();
                        }
                        requireExtensionBinding(tenant, sessionId, binding);
                        childServers = store.externalPackageChildMcpServers(session, binding, selected);
                    } else {
                        childServers = Optional.empty();
                    }
                    Map<String, Map<String, String>> settings = Collections.synchronizedMap(new LinkedHashMap<>());
                    Map<String, Object> manifests = Collections.synchronizedMap(new LinkedHashMap<>());
                    List<CompletableFuture<Void>> uploads = new ArrayList<>();
                    Semaphore concurrency = new Semaphore(EXTENSION_UPLOAD_CONCURRENCY);
                    for (var parsed : parsedPins) {
                        if (presentDigests.contains(parsed.packageDigest())) {
                            try {
                                var meta = packages.resolvePinMetadata(tenant, binding.getRequest().getScope().getWorkspaceId(), parsed);
                                if (meta == null) {
                                    // Fallback for mocked ExtensionPackages without resolvePinMetadata stub.
                                    uploads.add(prepareExtension(packages, binding, sessionId, parsed, fetch, settings, manifests, bindingKey, concurrency)
                                            .toCompletableFuture());
                                    continue;
                                }
                                putManifestMetadata(manifests, parsed.extensionId(), meta.descriptor().manifest());
                                settings.put(parsed.extensionId(), meta.settings());
                            } catch (IOException error) {
                                return CompletableFuture.failedFuture(error);
                            }
                        } else {
                            uploads.add(prepareExtension(packages, binding, sessionId, parsed, fetch, settings, manifests, bindingKey, concurrency)
                                    .toCompletableFuture());
                        }
                    }
                    CompletableFuture<Void> delivery = uploads.isEmpty()
                            ? CompletableFuture.completedFuture(null)
                            : CompletableFuture.allOf(uploads.toArray(CompletableFuture[]::new));
                    return delivery.thenApply(ignored -> {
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
                            requireExtensionBinding(tenant, sessionId, binding);
                            prepared.put("externalPackageChildren", true);
                            childServers.ifPresent(servers -> prepared.put("externalPackageChildMcpServers", servers));
                        }
                        return prepared;
                    });
                });
            });
        });
    }

    /**
     * Probes the Worker package cache for a workspace's extension pins, uploads any missing archives
     * in parallel, and triggers Worker pre-materialization so the first prompt runs with zero uploads
     * and pre-extracted templates. Intended for post-claim / pre-RUNNING warmup.
     */
    public CompletionStage<ExtensionPrewarmReceipt> prewarmExtensionPackages(
            String tenant, String workspace, List<ManagedExtensionPackages.Pin> pins) {
        ExtensionPackages packages = this.configuredPackages;
        if (packages == null || pins == null || pins.isEmpty()) {
            return CompletableFuture.completedFuture(new ExtensionPrewarmReceipt(0, 0, 0));
        }
        RuntimeBindingRecord binding = findReadyWorkspaceBinding(tenant, workspace);
        if (binding == null) {
            return CompletableFuture.completedFuture(new ExtensionPrewarmReceipt(pins.size(), 0, 0));
        }
        String bindingKey = extensionCacheKey(binding);
        Map<String, ManagedExtensionPackages.Pin> byDigest = new LinkedHashMap<>();
        for (ManagedExtensionPackages.Pin pin : pins) {
            if (pin != null && pin.packageDigest() != null) {
                byDigest.putIfAbsent(pin.packageDigest(), pin);
            }
        }
        if (byDigest.isEmpty()) {
            return CompletableFuture.completedFuture(new ExtensionPrewarmReceipt(0, 0, 0));
        }
        List<String> allDigests = new ArrayList<>(byDigest.keySet());
        var rawProbe = extensionTransport.probeExtensionPackages(binding, allDigests, true);
        CompletionStage<Set<String>> probeStage = (rawProbe == null
                ? CompletableFuture.<Set<String>>completedFuture(Set.of()) : rawProbe)
                .handle((found, error) -> error == null && found != null ? found : Set.of());
        return probeStage.thenCompose(present -> {
            recordConfirmedDigests(bindingKey, present);
            List<ManagedExtensionPackages.Pin> missing = byDigest.entrySet().stream()
                    .filter(entry -> !present.contains(entry.getKey()))
                    .map(Map.Entry::getValue)
                    .toList();
            if (missing.isEmpty()) {
                return CompletableFuture.completedFuture(
                        new ExtensionPrewarmReceipt(allDigests.size(), present.size(), 0));
            }
            CompletionStage<Boolean> capStage = WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(binding.getRequest())
                    && packages.supportsSignedDownload()
                    ? Optional.ofNullable(extensionTransport.supportsExtensionFetch(binding))
                            .orElseGet(() -> CompletableFuture.completedFuture(false))
                            .handle((val, err) -> err == null && Boolean.TRUE.equals(val))
                    : CompletableFuture.completedFuture(false);
            return capStage.thenCompose(fetch -> {
                Semaphore concurrency = new Semaphore(EXTENSION_UPLOAD_CONCURRENCY);
                List<String> uploadedDigests = Collections.synchronizedList(new ArrayList<>());
                List<CompletableFuture<Void>> tasks = new ArrayList<>(missing.size());
                for (var pin : missing) {
                    CompletableFuture<Void> task = CompletableFuture.runAsync(() -> {
                        boolean acquired = false;
                        try {
                            concurrency.acquire();
                            acquired = true;
                            try (var resolved = fetch
                                    ? packages.resolveExternalPin(tenant, workspace, pin)
                                    : packages.resolvePin(tenant, workspace, pin)) {
                                CompletionStage<Map<String, Object>> stage = switch (resolved) {
                                    case ExtensionPackages.ResolvedPackage staged ->
                                            extensionTransport.installExtensionPackage(binding, pin.packageDigest(), staged.archive());
                                    case ExtensionPackages.SignedPackage signed ->
                                            extensionTransport.fetchExtensionPackage(binding, pin.packageDigest(), signed.download());
                                };
                                stage.toCompletableFuture().join();
                                uploadedDigests.add(pin.packageDigest());
                                recordConfirmedDigests(bindingKey, Set.of(pin.packageDigest()));
                            }
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                            throw new RuntimeException(interrupted);
                        } catch (IOException error) {
                            throw new RuntimeException(error);
                        } finally {
                            if (acquired) {
                                concurrency.release();
                            }
                        }
                    });
                    tasks.add(task);
                }
                return CompletableFuture.allOf(tasks.toArray(CompletableFuture[]::new)).thenCompose(ignored -> {
                    if (uploadedDigests.isEmpty()) {
                        return CompletableFuture.completedFuture(
                                new ExtensionPrewarmReceipt(allDigests.size(), present.size(), 0));
                    }
                    var warmStage = extensionTransport.probeExtensionPackages(binding, uploadedDigests, true);
                    CompletionStage<Set<String>> prematerializeStage = (warmStage == null
                            ? CompletableFuture.<Set<String>>completedFuture(Set.of()) : warmStage)
                            .handle((warmed, err) -> warmed == null ? Set.of() : warmed);
                    return prematerializeStage.thenApply(warmed ->
                            new ExtensionPrewarmReceipt(allDigests.size(), present.size(), uploadedDigests.size()));
                });
            });
        });
    }

    private RuntimeBindingRecord findReadyWorkspaceBinding(String tenant, String workspace) {
        List<RuntimeBindingRecord> page = extensionBindings.findByStorage(tenant, workspace, null, 32);
        for (RuntimeBindingRecord binding : page) {
            if (binding != null && binding.isActive() && binding.getState() == RuntimeBindingRecord.State.READY
                    && !binding.isDrainRequested() && binding.getLease() != null
                    && binding.getRequest() != null && binding.getRequest().getScope() != null
                    && tenant.equals(binding.getRequest().getScope().getTenantId())
                    && workspace.equals(binding.getRequest().getScope().getWorkspaceId())) {
                return binding;
            }
        }
        return null;
    }

    private static String extensionCacheKey(RuntimeBindingRecord binding) {
        if (binding == null || binding.getLease() == null) {
            return null;
        }
        RuntimeLease lease = binding.getLease();
        return binding.getBindingId() + ":" + binding.getGeneration() + ":"
                + lease.getRuntimeInstanceId() + ":" + lease.getLeaseId() + ":" + lease.getEpoch();
    }

    private void recordConfirmedDigests(String bindingKey, Collection<String> digests) {
        if (bindingKey == null || digests == null || digests.isEmpty()) {
            return;
        }
        if (confirmedWorkerDigests.size() >= MAX_CONFIRMED_BINDINGS && !confirmedWorkerDigests.containsKey(bindingKey)) {
            confirmedWorkerDigests.clear();
        }
        confirmedWorkerDigests.computeIfAbsent(bindingKey, ignored -> ConcurrentHashMap.newKeySet()).addAll(digests);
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

    private CompletionStage<Void> prepareExtension(ExtensionPackages packages, RuntimeBindingRecord binding, String sessionId,
            ManagedExtensionPackages.Pin parsed, boolean fetch, Map<String, Map<String, String>> settings,
            Map<String, Object> manifests, String bindingKey, Semaphore concurrency) {
        String tenant = binding.getRequest().getScope().getTenantId();
        String workspace = binding.getRequest().getScope().getWorkspaceId();
        boolean acquired = false;
        try {
            concurrency.acquire();
            acquired = true;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return CompletableFuture.failedFuture(interrupted);
        }
        try {
            var resolved = fetch ? packages.resolveExternalPin(tenant, workspace, parsed) : packages.resolvePin(tenant, workspace, parsed);
            try {
                putManifestMetadata(manifests, parsed.extensionId(), resolved.descriptor().manifest());
                return installExtensionPackage(tenant, sessionId, binding, parsed.packageDigest(), resolved)
                        .whenComplete((ignored, error) -> {
                            try {
                                resolved.close();
                            } finally {
                                concurrency.release();
                            }
                        })
                        .thenAccept(ignored -> {
                            recordConfirmedDigests(bindingKey, Set.of(parsed.packageDigest()));
                            settings.put(parsed.extensionId(), resolved.settings());
                        });
            } catch (RuntimeException error) {
                try {
                    resolved.close();
                } finally {
                    concurrency.release();
                }
                throw error;
            }
        } catch (IOException error) {
            if (acquired) {
                concurrency.release();
            }
            return CompletableFuture.failedFuture(error);
        }
    }

    private RuntimeBindingRecord requireExtensionBinding(String tenantId, String sessionId, RuntimeBindingRecord expected) {
        SessionRecord session = store.requireSession(tenantId, sessionId);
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
                                || !sessionId.equals(binding.getRequest().getIsolationKey())))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return binding;
    }

    private CompletionStage<Map<String, Object>> installExtensionPackage(String tenantId,
            String sessionId, RuntimeBindingRecord expected, String digest, ExtensionPackages.PreparedPackage resolved) {
        var binding = requireExtensionBinding(tenantId, sessionId, expected);
        var installation = switch (resolved) {
            case ExtensionPackages.ResolvedPackage staged -> extensionTransport.installExtensionPackage(binding, digest, staged.archive());
            case ExtensionPackages.SignedPackage signed -> extensionTransport.fetchExtensionPackage(binding, digest, signed.download());
        };
        return installation.thenApply(result -> {
            var current = extensionBindings.findById(expected.getBindingId());
            if (current == null || current.getGeneration() != binding.getGeneration()
                    || !current.getRequest().equals(binding.getRequest())
                    || !Objects.equals(current.getProvisionSeed(), binding.getProvisionSeed())
                    || current.getState() != RuntimeBindingRecord.State.READY
                    || current.isDrainRequested() || !sameExtensionLease(current.getLease(), binding.getLease())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return result;
        });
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
    public CompletionStage<List<com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt>> drainHarnessReceipts(String tenantId,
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
