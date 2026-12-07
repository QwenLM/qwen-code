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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;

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
    private static final Set<String> LIFECYCLE_FENCED = Set.of("CLOSING", "CLOSED", "ARCHIVING", "ARCHIVED", "DELETING", "DELETED");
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
        extensionTransport.configureExtensionPreparation((binding, sessionId, operation) -> {
            String tenant = binding.getRequest().getScope().getTenantId();
            @SuppressWarnings("unchecked")
            var selected = (List<Map<String, Object>>) operation.get("extensions");
            CompletionStage<Boolean> capability = CompletableFuture.completedFuture(false);
            if (!selected.isEmpty() && WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(binding.getRequest())
                    && packages.supportsSignedDownload()) {
                try {
                    capability = extensionTransport.supportsExtensionFetch(requireExtensionBinding(tenant, sessionId, binding));
                } catch (RuntimeException error) {
                    return CompletableFuture.failedFuture(error);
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
                Map<String, Map<String, String>> settings = new LinkedHashMap<>();
                Map<String, Object> manifests = new LinkedHashMap<>();
                CompletionStage<Void> delivery = CompletableFuture.completedFuture(null);
                for (var pin : selected) {
                    delivery = delivery.thenCompose(ignored -> prepareExtension(packages, binding, sessionId, pin, fetch, settings, manifests));
                }
                return delivery.thenApply(ignored -> {
                    Map<String, Object> prepared = new LinkedHashMap<>(operation);
                    prepared.put("settings", settings);
                    prepared.put("packageManifests", manifests);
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
    }

    private CompletionStage<Void> prepareExtension(ExtensionPackages packages, RuntimeBindingRecord binding, String sessionId,
            Map<String, Object> pin, boolean fetch, Map<String, Map<String, String>> settings, Map<String, Object> manifests) {
        String tenant = binding.getRequest().getScope().getTenantId();
        String workspace = binding.getRequest().getScope().getWorkspaceId();
        var parsed = new ManagedExtensionPackages.Pin((String) pin.get("extensionId"), ((Number) pin.get("packageRevision")).longValue(),
                (String) pin.get("packageDigest"), pin.get("settingsRevision") == null ? null : ((Number) pin.get("settingsRevision")).longValue());
        try {
            var resolved = fetch ? packages.resolveExternalPin(tenant, workspace, parsed) : packages.resolvePin(tenant, workspace, parsed);
            try {
                var manifest = resolved.descriptor().manifest();
                Map<String, Object> metadata = new LinkedHashMap<>(Map.of(
                        "schemaVersion", manifest.schemaVersion(), "compilerVersion", manifest.compilerVersion(),
                        "name", manifest.name(), "version", manifest.version(),
                        "target", Map.of("platform", manifest.target().platform(), "arch", manifest.target().arch()),
                        "components", manifest.components()));
                if (manifest.sourceType() != null) {
                    metadata.put("sourceType", manifest.sourceType());
                    metadata.put("sourceRevision", manifest.sourceRevision());
                }
                manifests.put(parsed.extensionId(), metadata);
                return installExtensionPackage(tenant, sessionId, binding, parsed.packageDigest(), resolved)
                        .whenComplete((ignored, error) -> resolved.close())
                        .thenAccept(ignored -> settings.put(parsed.extensionId(), resolved.settings()));
            } catch (RuntimeException error) {
                resolved.close();
                throw error;
            }
        } catch (IOException error) {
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
