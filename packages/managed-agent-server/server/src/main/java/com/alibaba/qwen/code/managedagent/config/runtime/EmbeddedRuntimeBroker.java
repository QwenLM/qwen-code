package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.managedagent.adapters.workspace.ChildWorktreeGit;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceProvider;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcExternalOwnerRecoveryRepository;
import com.alibaba.qwen.code.managedagent.persistence.JdbcRuntimeStageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.ManagedRuntimeCoordinator;
import com.alibaba.qwen.code.managedagent.workspace.runtime.RuntimeRecoveryCoordinator;
import com.alibaba.qwen.code.managedagent.workspace.runtime.SessionListPlacement;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkerEnvironmentRouting;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeProvisioner;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.ExternalRuntimeKinds;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeOwnerLossDeclaration;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalOwnerLossDeclarer;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceAcquisitionVerifier;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeBackendSelection;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeAccess;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.transaction.PlatformTransactionManager;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class EmbeddedRuntimeBroker implements RuntimeWarmer, SessionListPlacement,
        com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoveryGateway,
        WorkerEnvironmentRouting.Source, AutoCloseable {
    private static final Logger LOG = LoggerFactory.getLogger(
            EmbeddedRuntimeBroker.class);
    public static final Duration LEASE = Duration.ofSeconds(30);
    private final RuntimeBrokerService service;
    private final RuntimeRecoveryCoordinator recovery;
    private final WorkspaceRuntimeResolver workspaces;
    private final JdbcWorkspaceExecutionStore listWorkspaces;
    private final ChildWorkspaceProvider childWorkspaces;
    private final ManagedRuntimeCoordinator coordinator;
    private final ExecutorService extensionExecutor;
    private final RuntimeProvisioner primaryProvisioner;
    private final RuntimeProvisioner externalProvisioner;
    private final ExternalOwnerLossDeclarer ownerLossDeclaration;
    private final boolean externalWorkspaceSelected;
    private final RuntimeBindingRepository extensionBindings;
    private final WorkspacePhysicalTransport extensionTransport;
    private final List<HttpRuntimeTransport> httpTransports;
    private final List<HttpRuntimeTransport> ownedHttpTransports;
    private final SshConnections sshConnections;
    private final ManagedAgentProperties.RuntimeBroker brokerSettings;
    private final ExternalStorageRegistrationStore externalRegistrations;
    private final ExternalShellPublicationProducer externalShellProducer;
    private final JdbcTemplate jdbc;
    private final JdbcRuntimeStageStore stageStore;
    private final WorkerEnvironmentCache workerEnvironmentCache;

    public EmbeddedRuntimeBroker(SessionQueryStore store,
            ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository) {
        this(store, properties, bindingRepository, sessionRepository, executionRepository, null);
    }

    public EmbeddedRuntimeBroker(SessionQueryStore store,
            ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            JdbcWorkspaceExecutionStore workspaceExecutionStore) {
        this(store, properties, bindingRepository, sessionRepository,
                executionRepository, workspaceExecutionStore, null, null);
    }

    public EmbeddedRuntimeBroker(SessionQueryStore store,
            ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            JdbcWorkspaceExecutionStore workspaceExecutionStore,
            ToolPublicationStore publications,
            ToolPublicationDataStore publicationData) {
        this(store, properties, bindingRepository, sessionRepository, executionRepository,
                workspaceExecutionStore, publications, publicationData, null, null, null, null);
    }

    public EmbeddedRuntimeBroker(SessionQueryStore store,
            ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            JdbcWorkspaceExecutionStore workspaceExecutionStore,
            ToolPublicationStore publications,
            ToolPublicationDataStore publicationData,
            SshWorkspaceService ssh) {
        this(store, properties, bindingRepository, sessionRepository, executionRepository,
                workspaceExecutionStore, publications, publicationData, null, null, ssh, null);
    }

    public EmbeddedRuntimeBroker(SessionQueryStore store, ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository, RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository, JdbcWorkspaceExecutionStore workspaceExecutionStore,
            ToolPublicationStore publications, ToolPublicationDataStore publicationData,
            JdbcTemplate jdbc,
            PlatformTransactionManager manager) {
        this(store, properties, bindingRepository, sessionRepository, executionRepository,
                workspaceExecutionStore, publications, publicationData, jdbc, manager, null, null);
    }

    public EmbeddedRuntimeBroker(SessionQueryStore store, ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository, RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository, JdbcWorkspaceExecutionStore workspaceExecutionStore,
            ToolPublicationStore publications, ToolPublicationDataStore publicationData,
            JdbcTemplate jdbc,
            PlatformTransactionManager manager, SshWorkspaceService ssh,
            ExternalRuntimeClient externalRuntime) {
        this(store, properties, bindingRepository, sessionRepository, executionRepository, workspaceExecutionStore,
                publications, publicationData, jdbc, manager, ssh, externalRuntime, null);
    }

    public EmbeddedRuntimeBroker(SessionQueryStore store, ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository, RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository, JdbcWorkspaceExecutionStore workspaceExecutionStore,
            ToolPublicationStore publications, ToolPublicationDataStore publicationData,
            JdbcTemplate jdbc,
            PlatformTransactionManager manager, SshWorkspaceService ssh,
            ExternalRuntimeClient externalRuntime,
            WorkspacePhysicalTransport externalRuntimeTransport) {
        ManagedAgentProperties.RuntimeBroker broker =
                properties.getRuntimeBroker();
        require(broker.getToken(), "Runtime Broker token");
        require(broker.getWorkspaceGeneration(),
                "Runtime Broker workspace generation");
        require(broker.getWorkspaceCwd(), "Runtime Broker workspace cwd");
        Duration v3ResultWindow = broker.getV3ResultWindow();
        if (v3ResultWindow == null || v3ResultWindow.compareTo(
                RuntimeBrokerService.MIN_V3_RESULT_WINDOW) < 0) {
            // A suffix-less number binds as seconds, so this floor refuses
            // only sub-second values; a stale milliseconds-style override
            // passes. Fail before the provisioner exists rather than
            // degrade every v3 execution.
            throw new IllegalStateException(
                    "Runtime Broker v3 result window must be at least "
                            + RuntimeBrokerService.MIN_V3_RESULT_WINDOW);
        }
        String workspaceCwd = resolveWorkspaceCwd(broker);
        String workspaceId = resolveWorkspaceId(broker, workspaceCwd);
        require(properties.getHarness().getCapabilityDigest(),
                "Hosted Harness capability digest");
        var selection = RuntimeBackendSelection.from(properties);
        var registry = new RuntimeProviderRegistry();
        boolean remote = selection.includes(RuntimeProviderKinds.SSH_PROCESS);
        if (remote && (ssh == null || !ssh.configured() || workspaceExecutionStore == null)) {
            throw new IllegalStateException("SSH Runtime requires configured Workspace services");
        }
        boolean externalPrimary = ExternalRuntimeKinds.isExternal(broker.getProvisioner());
        // The external-workspace primary lane keys on the configured provisioner even
        // when the broker flag is off (direct construction); companion mode adds the
        // kind through the selection of an enabled broker.
        boolean externalWorkspace = ExternalRuntimeKinds.isWorkspace(broker.getProvisioner())
                || selection.includes(RuntimeProviderKinds.EXTERNAL_WORKSPACE);
        boolean externalCompanion = externalWorkspace && !externalPrimary;
        this.externalWorkspaceSelected = externalWorkspace;
        List<HttpRuntimeTransport> transports = new ArrayList<>();
        List<HttpRuntimeTransport> ownedTransports = new ArrayList<>();
        HttpRuntimeTransport http = null;
        if (remote) {
            http = new HttpRuntimeTransport(ssh.connections()::resolveEndpoint);
            transports.add(http);
            ownedTransports.add(http);
        } else if (!externalPrimary || externalRuntimeTransport == null) {
            http = new HttpRuntimeTransport();
            transports.add(http);
            ownedTransports.add(http);
        }
        this.sshConnections = remote ? ssh.connections() : null;
        this.extensionBindings = bindingRepository;
        this.jdbc = jdbc;
        this.brokerSettings = broker;
        this.externalRegistrations = jdbc == null || manager == null ? null
                : new ExternalStorageRegistrationStore(jdbc, manager);
        this.listWorkspaces = workspaceExecutionStore;
        this.workspaces = workspaceExecutionStore == null ? null
                : new WorkspaceRuntimeResolver(store, workspaceExecutionStore, properties, ssh, externalRegistrations);
        if (this.workspaces != null) {
            // Let the capability hint require the same recorded terminal digest
            // the relay's admission checks, so it never advertises a refused terminal.
            this.workspaces.setBindingRepository(bindingRepository);
        }
        WorkspaceRuntimeResolver workspaces = this.workspaces;
        RuntimeProviderDependencies dependencies = new RuntimeProviderDependencies() {
            private ExternalStorageRegistry external;

            @Override
            public RuntimeBindingRepository bindings() { return bindingRepository; }

            @Override
            public Optional<ExternalRuntimeClient> externalRuntime() {
                return Optional.ofNullable(externalRuntime);
            }

            @Override
            public Optional<WorkspacePhysicalTransport> externalRuntimeTransport() {
                return Optional.ofNullable(externalRuntimeTransport);
            }

            @Override
            public ExternalStorageRegistry externalStorage() {
                if (jdbc == null || manager == null) {
                    return RuntimeProviderDependencies.super.externalStorage();
                }
                if (external == null) {
                    external = new ExternalStorageRegistrationStore(jdbc, manager);
                }
                return external;
            }

            @Override
            public SshRuntimeAccess ssh() {
                if (ssh == null || !ssh.configured()) {
                    return RuntimeProviderDependencies.super.ssh();
                }
                return ssh;
            }
        };
        try {
            registry.validateSelected(properties, dependencies);
        } catch (RuntimeException | Error failure) {
            closeOwnedTransports(ownedTransports);
            throw failure;
        }
        this.childWorkspaces = broker.isChildWorkspacesEnabled()
                ? childWorkspaces(workspaces, broker) : null;
        WorkspacePhysicalTransport externalWorker = (externalPrimary || externalCompanion)
                ? dependencies.externalRuntimeTransport().orElse(http)
                : null;
        RoutingWorkspacePhysicalTransport routingTransport = externalCompanion
                && dependencies.externalRuntimeTransport().isPresent()
                        ? new RoutingWorkspacePhysicalTransport(http, dependencies.externalRuntimeTransport().get())
                        : null;
        RuntimeTransport provisionerTransport;
        if (externalPrimary && externalWorker != null) {
            provisionerTransport = externalWorker;
        } else if (remote && !RuntimeProviderKinds.SSH_PROCESS.equals(broker.getProvisioner())) {
            HttpRuntimeTransport localHttp = new HttpRuntimeTransport();
            ownedTransports.add(localHttp);
            transports.add(localHttp);
            provisionerTransport = localHttp;
        } else {
            provisionerTransport = http;
        }
        if (provisionerTransport instanceof HttpRuntimeTransport httpProvisioner
                && !transports.contains(httpProvisioner)) {
            transports.add(httpProvisioner);
        }
        RuntimeProvisioner baseProvisioner;
        try {
            baseProvisioner = provisioner(properties, provisionerTransport, dependencies);
        } catch (RuntimeException | Error failure) {
            closeOwnedTransports(ownedTransports);
            throw failure;
        }
        this.primaryProvisioner = baseProvisioner;
        RuntimeProvisioner externalDelegate = externalPrimary ? baseProvisioner : null;
        boolean routeSsh = remote && !RuntimeProviderKinds.SSH_PROCESS.equals(broker.getProvisioner());
        if (routeSsh || externalCompanion) {
            try {
                var routed = CompanionRuntimeRouter.route(baseProvisioner, routeSsh, remote,
                        externalCompanion, registry, properties, http, externalWorker,
                        routingTransport, dependencies, ssh, jdbc, externalRegistrations);
                baseProvisioner = routed.provisioner();
                if (routed.externalDelegate() != null) {
                    externalDelegate = routed.externalDelegate();
                }
            } catch (RuntimeException | Error failure) {
                closeOwnedTransports(ownedTransports);
                throw failure;
            }
        }
        this.externalProvisioner = externalDelegate;
        ExternalWorkspaceAcquisitionVerifier workspaceVerifier =
                externalDelegate instanceof ExternalWorkspaceAcquisitionVerifier verifier ? verifier
                        : ignored -> CompletableFuture.failedFuture(
                                WorkspaceExecutionStore.unavailable());
        WorkspacePhysicalTransport workerTransport = routingTransport != null ? routingTransport
                : (externalPrimary && externalWorker != null ? externalWorker : http);
        if (workerTransport instanceof HttpRuntimeTransport httpWorker && !transports.contains(httpWorker)) {
            transports.add(httpWorker);
        }
        this.extensionTransport = workerTransport;
        RuntimeTransport transport = workspaces == null ? workerTransport
                : new WorkspaceRuntimeTransport(workerTransport, workspaces, workspaceExecutionStore,
                        bindingRepository, sessionRepository, workspaceVerifier::verifyAcquisition);
        if (transport instanceof WorkspaceRuntimeTransport workspaceTransport
                && primaryProvisioner instanceof com.alibaba.qwen.code.runtimebroker.spi.ConfinedWorkspaceHandbackVerifier local) {
            workspaceTransport.configureConfinedHandback(local::verifyConfinedHandback);
        }
        RuntimeProvisioner provisioner = workspaces == null ? baseProvisioner
                : new WorkspaceRuntimeProvisioner(
                        baseProvisioner, workspaces, workspaceExecutionStore, bindingRepository);
        HarnessSessionResolver resolver = ManagedRuntimeCoordinator.resolver(
                store, workspaces, properties, workspaceId, workspaceCwd, workspaceExecutionStore);
        ObjectMapper mapper = new ObjectMapper();
        // The external foreground-Shell lane (#15512 slice C) needs both halves:
        // the worker's own read routes and the control-plane producer store. With
        // either missing the lane stays unavailable and dispatch refuses.
        this.externalShellProducer = publicationData == null || externalRegistrations == null
                || !externalWorkspace
                        ? null
                        : new ExternalShellPublicationProducer(workerTransport, publicationData, externalRegistrations);
        this.httpTransports = List.copyOf(transports);
        this.ownedHttpTransports = List.copyOf(ownedTransports);
        com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication externalShell =
                externalShellProducer;
        RuntimePublicationVerifier verifier = publications == null || publicationData == null
                ? null : new RuntimePublicationVerifier() {
                    @Override
                    public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                            String id, String token) {
                        var grant = publications.verifyDispatchGrant(execution, id, token);
                        var binding = grant.binding();
                        var fields = mapper.convertValue(binding,
                                new TypeReference<Map<String, Object>>() { });
                        var runtime = bindingRepository.findById(execution.getBindingId());
                        var storage = remote && runtime != null ? ssh.runtimeStorage(runtime.getRequest().getScope()) : null;
                        String publicationUrl = storage == null ? properties.getToolPublication().getServiceBaseUrl()
                                : ssh.connections().publicationEndpoint(ssh.node(storage.nodeId())).toString();
                        // Only the external lane needs the horizon: its worker
                        // keeps the capture locally and never sees this grant.
                        long expiresAt = runtime != null
                                && com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile
                                        .usesExternalBrokerPull(runtime.getRequest())
                                ? grant.expiresAt() : 0L;
                        return new RuntimePublicationGrant(id, token, publicationUrl, fields, expiresAt);
                    }

                    @Override
                    public Map<String, Object> finished(ToolExecutionRecord execution) {
                        var saved = publicationData.finishedForBroker(execution);
                        return saved == null ? null : mapper.convertValue(saved.path("result"),
                                new TypeReference<Map<String, Object>>() { });
                    }

                    @Override
                    public Map<String, Object> receipt(ToolExecutionRecord execution) {
                        var saved = publicationData.receiptForBroker(execution);
                        return saved == null ? null : mapper.convertValue(saved,
                                new TypeReference<Map<String, Object>>() { });
                    }

                    @Override
                    public com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication externalShell() {
                        return externalShell;
                    }
                };
        String brokerOwnerId = UUID.randomUUID().toString();
        JdbcExternalOwnerRecoveryRepository ownerRecoveryHolderReleaser =
                jdbc != null && manager != null && externalRegistrations != null
                        ? new JdbcExternalOwnerRecoveryRepository(jdbc, externalRegistrations, manager)
                        : null;
        try {
            this.service = new RuntimeBrokerService(resolver, provisioner,
                    transport, bindingRepository, sessionRepository,
                    executionRepository, brokerOwnerId, LEASE,
                    LEASE, verifier, v3ResultWindow);
            this.service.configureConfirmFreshness(RuntimeBrokerService.DEFAULT_CONFIRM_FRESHNESS);
            this.workerEnvironmentCache = new WorkerEnvironmentCache(
                    this.service::isBindingWarm,
                    this.extensionTransport::observeWorkerEnvironment,
                    RuntimeBrokerService.DEFAULT_CONFIRM_FRESHNESS,
                    Clock.systemUTC());
            this.ownerLossDeclaration = ownerRecoveryHolderReleaser != null
                    ? new RuntimeOwnerLossDeclaration(
                            bindingRepository, sessionRepository, executionRepository,
                            provisioner, ownerRecoveryHolderReleaser::releaseExternalHolders,
                            brokerOwnerId, LEASE, Clock.systemUTC())
                    : new RuntimeOwnerLossDeclaration(
                            bindingRepository, sessionRepository, executionRepository,
                            provisioner, brokerOwnerId, LEASE, Clock.systemUTC());
            if (jdbc != null) {
                this.stageStore = new JdbcRuntimeStageStore(jdbc);
                this.service.configureStageStore(this.stageStore);
            } else {
                this.stageStore = null;
            }
        } catch (RuntimeException | Error failure) {
            provisioner.close();
            if (externalShellProducer != null) {
                externalShellProducer.close();
            }
            closeOwnedTransports(ownedTransports);
            throw failure;
        }
        this.recovery = broker.isTrustedLocalRebootRecovery()
                ? new RuntimeRecoveryCoordinator(service, bindingRepository) : null;
        this.extensionExecutor = Executors.newThreadPerTaskExecutor(
                Thread.ofVirtual().name("managed-extension-delivery-", 0).factory());
        this.coordinator = new ManagedRuntimeCoordinator(
                service, store, workspaces, childWorkspaces, ssh, primaryProvisioner,
                extensionBindings, extensionTransport, extensionExecutor);
        // Log the resolved window: a suffix-less config value binds as
        // seconds, so a stale milliseconds-style "1800000" meant as 30
        // minutes shows up here as PT500H.
        LOG.info("Embedded Runtime Broker ready (v3 result window {})",
                v3ResultWindow);
    }

    @Override
    public Map<String, String> observe(RuntimeBindingRecord binding) {
        return workerEnvironmentCache.observe(binding);
    }

    @Override
    public boolean isEnabled() {
        return coordinator.isEnabled();
    }

    public void configureExtensions(ManagedExtensionPackageService packages) {
        coordinator.configureExtensions(packages);
    }

    public void configureExtensions(ManagedExtensionPackageService packages, ManagedSessionSkills sessionSkills) {
        coordinator.configureExtensions(packages, sessionSkills);
    }

    @Override
    public void recordPrewarmedDigests(
            RuntimeBindingRecord binding,
            Collection<String> digests) {
        coordinator.recordPrewarmedDigests(binding, digests);
    }

    @Override
    public CompletionStage<Set<String>> prewarmExtensionPackages(
            RuntimeBindingRecord binding,
            Collection<ManagedExtensionPackages.Pin> pins) {
        return coordinator.prewarmExtensionPackages(binding, pins);
    }

    @Override
    public void prewarmReadyWorkspaceExtensions(
            String tenantId, String sessionId, Collection<ManagedExtensionPackages.Pin> pins) {
        coordinator.prewarmReadyWorkspaceExtensions(tenantId, sessionId, pins);
    }

    @Override
    public void invalidateConfirmedDigests(String leaseId) {
        workerEnvironmentCache.invalidateLease(leaseId);
        coordinator.invalidateConfirmedDigests(leaseId);
    }

    public void configureTracer(ManagedTracer tracer) {
        ManagedTracer resolved = tracer == null ? ManagedTracer.NOOP : tracer;
        for (HttpRuntimeTransport transport : httpTransports) {
            transport.withTracer(resolved);
        }
        if (externalShellProducer != null) {
            externalShellProducer.configureTracer(resolved);
        }
        if (sshConnections != null) {
            sshConnections.configureTracer(resolved);
        }
        service.configureTracer(resolved);
    }

    public void configureActionParkingMetrics(ActionParkingMetrics metrics) {
        if (stageStore != null) {
            stageStore.configureActionParkingMetrics(metrics);
        }
    }

    public void configureMetrics(ManagedMetrics metrics) {
        service.configureMetrics(metrics == null ? ManagedMetrics.NOOP : metrics);
    }

    @Override
    public CompletionStage<Void> warm(String sessionId) {
        return coordinator.warm(sessionId);
    }

    @Override
    public boolean isWarm(String sessionId) {
        return coordinator.isWarm(sessionId);
    }

    @Override
    public CompletionStage<Void> retryInitialWorkspaceRuntime(String tenantId, String sessionId) {
        return service.retryInitialWorkspaceRuntime(tenantId, sessionId);
    }

    /**
     * Marks an unbound Harness Session closed for later warm calls without
     * tearing down the worker. Workspace-bound close uses the durable fence
     * and harness-level drain through requestWorkspaceClose and closeWorkspace.
     */
    @Override
    public CompletionStage<Void> drain(String sessionId) {
        return coordinator.drain(sessionId);
    }

    @Override
    public boolean supportsWorkspaceClose() {
        return coordinator.supportsWorkspaceClose();
    }

    @Override
    public boolean supportsWorkspaceClose(String profile) {
        return (WorkspaceToolProfiles.isExternal(profile)
                || RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(brokerSettings.getProvisioner())
                        && WorkspaceToolProfiles.isPublicShell(profile))
                ? externalWorkspaceSelected
                        && externalRegistrations != null
                        && service.supportsDrainedStopKind(RuntimeProviderKinds.EXTERNAL_WORKSPACE)
                : supportsWorkspaceClose();
    }

    @Override
    public boolean supportsWorkspaceContextChange(ContextBinding binding) {
        return coordinator.supportsWorkspaceContextChange(binding);
    }

    @Override
    public Map<String, LocalHints> localHints(String tenant, List<SessionRecord> sessions, Set<String> terminalCandidates) {
        if (listWorkspaces == null || !RuntimeProviderKinds.LOCAL_PROCESS.equals(brokerSettings.getProvisioner())
                || !RuntimeProviderKinds.LOCAL_PROCESS.equals(primaryProvisioner.kind())
                || !(extensionBindings instanceof JdbcRuntimeBindingRepository bindings)) {
            return Map.of();
        }
        var candidates = sessions.stream().filter(session -> tenant.equals(session.tenantId())
                && session.workspace() != null && tenant.equals(session.workspace().getTenantId())
                && !WorkspaceToolProfiles.isExternal(session.toolProfile())).toList();
        var local = listWorkspaces.localListStorages(tenant, candidates.stream()
                .map(session -> session.workspace().getStorageId()).distinct().toList());
        var placed = candidates.stream().filter(session -> local.contains(session.workspace().getStorageId())).toList();
        var terminals = workspaces.localTerminalEnabled() ? placed.stream()
                .filter(session -> terminalCandidates.contains(session.sessionId())).toList() : List.<SessionRecord>of();
        var roots = listWorkspaces.listCreatedRoots(tenant, terminals.stream().map(SessionRecord::workspace)
                .filter(binding -> !workspaces.hasConfiguredMount(binding)).map(ContextBinding::getStorageId).distinct().toList());
        var mounted = terminals.stream().filter(session -> workspaces.listMountAvailable(session.workspace(), roots))
                .map(SessionRecord::sessionId).toList();
        var ready = bindings.latestReadyForList(tenant, mounted);
        Map<String, LocalHints> hints = new HashMap<>();
        boolean close = coordinator.localWorkspaceCloseSupported();
        for (var session : placed) {
            hints.put(session.sessionId(), new LocalHints(close,
                    WorkspaceRuntimeResolver.terminalDigestReady(ready.get(session.sessionId()))));
        }
        return hints;
    }

    @Override
    public boolean supportsWorkspaceClose(ContextBinding binding) {
        boolean externalBinding = RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(brokerSettings.getProvisioner())
                || (workspaces != null && binding != null && workspaces.isExternalBinding(binding));
        if (externalBinding) {
            if (!externalWorkspaceSelected || binding == null || externalRegistrations == null || jdbc == null
                    || !service.supportsDrainedStopKind(RuntimeProviderKinds.EXTERNAL_WORKSPACE)) {
                return false;
            }
            try {
                var registered = externalRegistrations.find(binding.getTenantId(), binding.getStorageId()).orElse(null);
                return registered != null && binding.getWorkspaceId().equals(registered.tenantWorkspaceId())
                        && brokerSettings.getExternalProviderId().equals(registered.providerId())
                        && !jdbc.queryForList("SELECT 1 FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?"
                                + " AND workspace_generation = ? AND storage_id = ? AND workspace_kind = 'ROOT'",
                                Integer.class, binding.getTenantId(), binding.getWorkspaceId(), binding.getWorkspaceGeneration(), binding.getStorageId()).isEmpty();
            } catch (RuntimeBrokerException | DataAccessException unavailable) {
                return false;
            }
        }
        return coordinator.supportsWorkspaceClose(binding);
    }

    @Override
    public void requestWorkspaceClose(String tenantId, String sessionId) {
        coordinator.requestWorkspaceClose(tenantId, sessionId);
    }

    @Override
    public CompletionStage<Void> closeWorkspace(String tenantId, String sessionId) {
        return coordinator.closeWorkspace(tenantId, sessionId);
    }

    @Override
    public CompletionStage<Void> drainWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return coordinator.drainWorkspaceResources(tenantId, sessionId, authority);
    }

    @Override
    public CompletionStage<Void> prepareWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return coordinator.prepareWorkspaceResources(tenantId, sessionId, authority);
    }

    @Override
    public CompletionStage<Void> recoverStoppedWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return coordinator.recoverStoppedWorkspaceResources(tenantId, sessionId, authority);
    }

    @Override
    public ChildWorkspaceProvider childWorkspaces() {
        return coordinator.childWorkspaces();
    }

    private static ChildWorkspaceProvider childWorkspaces(WorkspaceRuntimeResolver workspaces,
            ManagedAgentProperties.RuntimeBroker broker) {
        if (workspaces == null) {
            throw new IllegalStateException("Child Workspaces require Workspace mounts");
        }
        ChildWorktreeGit git = new ChildWorktreeGit(broker.getChildWorkspaceGit(),
                broker.getChildWorkspaceGitTimeout());
        try {
            LOG.info("Child Workspaces enabled with {}", git.requireSupportedVersion());
        } catch (RuntimeException error) {
            git.close();
            throw error;
        }
        return new ChildWorkspaceProvider() {
            @Override
            public Path storageRoot(ContextBinding binding) {
                return workspaces.storageRoot(binding);
            }

            @Override
            public ChildWorktreeGit git() {
                return git;
            }
        };
    }

    @Override
    public void verifyWorkspaceCwdTarget(ContextBinding binding,
            String targetCwdRelative) {
        coordinator.verifyWorkspaceCwdTarget(binding, targetCwdRelative);
    }

    @Scheduled(scheduler = "runtimeRecoveryScheduler",
            fixedDelay = 5000)
    public void recoverSavedRuntimes() {
        if (recovery != null) {
            recovery.scan();
        }
    }

    @Override
    public void validateExternalTerminalOriginal(
            com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord binding) {
        if (!(externalProvisioner instanceof com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoverySupport external)) {
            throw new RuntimeBrokerException(409,
                    "external_workspace_retirement_unavailable",
                    "External Workspace retirement is unavailable", false);
        }
        external.validateTerminalOriginal(binding);
    }

    @Override
    public java.util.Map<String, Object> externalRecoveryProviderRequest(
            com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord binding) {
        if (!(externalProvisioner instanceof com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoverySupport external)) {
            throw new RuntimeBrokerException(409,
                    "external_workspace_recovery_unavailable",
                    "External Workspace recovery is unavailable", false);
        }
        return external.recoveryProviderRequest(binding);
    }

    public ExternalOwnerLossDeclarer externalOwnerLossDeclarer() {
        return ownerLossDeclaration;
    }

    @Override
    public CompletionStage<com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord>
            recoverExternalWorkspaceBinding(
                    String bindingId, long expectedGeneration,
                    long expectedVersion) {
        return service.recoverExternalWorkspaceBinding(
                bindingId, expectedGeneration, expectedVersion);
    }

    /**
     * The owned Runtime Broker Service, exposed for the child result relay
     * and the close cascade's binding probe at registration time. The
     * closing lifecycle stays with this Broker alone — the wiring uses
     * {@code destroyMethod = ""} so Spring never closes it twice.
     */
    public RuntimeBrokerService service() {
        return service;
    }

    /** The resolver this Broker already built, or null when there is no
     * workspace execution store. Exposed so the capability hint can share the
     * very same placement authority instead of a provider lookup that finds no
     * bean. */
    public WorkspaceRuntimeResolver workspaceRuntimeResolver() {
        return workspaces;
    }

    @Override
    public void close() {
        if (recovery != null) {
            recovery.close();
        }
        // Closing the service interrupts the
        // dispatch lanes. The producer's lane blocks inside guarded repository
        // calls, so it is torn down only after that, never underneath an
        // invocation that is still running.
        service.close();
        workerEnvironmentCache.clear();
        if (externalShellProducer != null) {
            externalShellProducer.close();
        }
        extensionExecutor.shutdownNow();
        closeOwnedTransports(ownedHttpTransports);
        if (childWorkspaces != null) {
            childWorkspaces.git().close();
        }
    }

    private static void closeOwnedTransports(List<HttpRuntimeTransport> transports) {
        for (HttpRuntimeTransport transport : transports) {
            transport.close();
        }
    }

    static RuntimeProvisioner provisioner(
            ManagedAgentProperties properties,
            RuntimeTransport transport,
            RuntimeProviderDependencies dependencies) {
        var broker = properties.getRuntimeBroker();
        if (broker.isTrustedLocalRebootRecovery()
                && (!broker.isDurableLocalProcess() || !RuntimeProviderKinds.LOCAL_PROCESS.equals(broker.getProvisioner()))) {
            if (!broker.isDurableLocalProcess()) {
                throw new IllegalStateException("Trusted reboot recovery requires durable local-process"
                        + " provisioning; enable durable local-process"
                        + " (QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS=true),"
                        + " or set trusted-local-reboot-recovery=false"
                        + " (QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY=false)");
            }
            throw new IllegalStateException("Trusted reboot recovery requires durable local-process"
                    + " provisioning with the local-process provisioner (configured: "
                    + broker.getProvisioner() + "); set trusted-local-reboot-recovery=false"
                    + " (QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY=false)"
                    + " for non-durable provisioners");
        }
        return new RuntimeProviderRegistry().create(properties, transport, dependencies);
    }

    /** The workspace ID this Broker resolves, which the Session Store shares. */
    public static String workspaceId(ManagedAgentProperties.RuntimeBroker broker) {
        return resolveWorkspaceId(broker, resolveWorkspaceCwd(broker));
    }

    private static String resolveWorkspaceCwd(
            ManagedAgentProperties.RuntimeBroker broker) {
        if (!RuntimeProviderKinds.LOCAL_PROCESS.equals(broker.getProvisioner())) {
            return broker.getWorkspaceCwd();
        }
        try {
            return Path.of(broker.getWorkspaceCwd()).toRealPath().toString();
        } catch (IOException error) {
            throw new IllegalStateException(
                    "Runtime Broker workspace cwd could not be resolved",
                    error);
        }
    }

    private static String resolveWorkspaceId(
            ManagedAgentProperties.RuntimeBroker broker,
            String workspaceCwd) {
        String configured = broker.getWorkspaceId();
        if (!RuntimeProviderKinds.LOCAL_PROCESS.equals(broker.getProvisioner())) {
            require(configured, "Runtime Broker workspace ID");
            return configured;
        }
        String expected;
        try {
            expected = DigestUtils.sha256Hex(
                    workspaceCwd.getBytes(StandardCharsets.UTF_8)).substring(0, 16);
        } catch (IllegalArgumentException error) {
            throw new IllegalStateException("SHA-256 is unavailable", error);
        }
        if (StringUtils.isBlank(configured)) {
            return expected;
        }
        if (!expected.equals(configured)) {
            throw new IllegalStateException("Runtime Broker workspace ID must"
                    + " match the canonical workspace path hash");
        }
        return configured;
    }

    private static void require(String value, String name) {
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException(name + " is required");
        }
    }
}
