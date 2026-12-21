package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.managedagent.adapters.workspace.ChildWorktreeGit;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceProvider;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcRuntimeStageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerRelayService;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerWorkspaceService;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.ManagedRuntimeCoordinator;
import com.alibaba.qwen.code.managedagent.workspace.runtime.RuntimeRecoveryCoordinator;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeProvisioner;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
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
import com.alibaba.qwen.code.runtimebroker.adapter.PersonalWorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.adapter.WorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.ExternalRuntimeKinds;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.routing.RoutingRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceAcquisitionVerifier;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort;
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
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class EmbeddedRuntimeBroker implements RuntimeWarmer,
        com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoveryGateway,
        com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerLostBindingCleaner,
        AutoCloseable {
    private static final Logger LOG = LoggerFactory.getLogger(
            EmbeddedRuntimeBroker.class);
    public static final Duration LEASE = Duration.ofSeconds(30);
    private final RuntimeBrokerService service;
    private final RuntimeRecoveryCoordinator recovery;
    private final WorkspaceRuntimeResolver workspaces;
    private final ChildWorkspaceProvider childWorkspaces;
    private final ManagedRuntimeCoordinator coordinator;
    private final ExecutorService extensionExecutor;
    private final RuntimeProvisioner primaryProvisioner;
    private final RuntimeBindingRepository extensionBindings;
    private final WorkspacePhysicalTransport extensionTransport;
    private final List<HttpRuntimeTransport> httpTransports;
    private final List<HttpRuntimeTransport> ownedHttpTransports;
    private final PersonalWorkerHttpAdapter personalHttpAdapter;
    private final PersonalWorkerWorkspaceService personalWorkspaces;
    private final SshConnections sshConnections;
    private final ManagedAgentProperties.RuntimeBroker brokerSettings;
    private final ExternalStorageRegistrationStore externalRegistrations;
    private final ExternalShellPublicationProducer externalShellProducer;
    private final JdbcTemplate jdbc;
    private final JdbcRuntimeStageStore stageStore;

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
            PlatformTransactionManager manager, SshWorkspaceService ssh) {
        this(store, properties, bindingRepository, sessionRepository, executionRepository,
                workspaceExecutionStore, publications, publicationData, jdbc, manager, ssh,
                null, null, null, null);
    }

    public EmbeddedRuntimeBroker(SessionQueryStore store, ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository, RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository, JdbcWorkspaceExecutionStore workspaceExecutionStore,
            ToolPublicationStore publications, ToolPublicationDataStore publicationData,
            JdbcTemplate jdbc,
            PlatformTransactionManager manager, SshWorkspaceService ssh,
            ExternalRuntimeClient externalRuntime) {
        this(store, properties, bindingRepository, sessionRepository, executionRepository, workspaceExecutionStore,
                publications, publicationData, jdbc, manager, ssh, externalRuntime, null, null, null);
    }

    public EmbeddedRuntimeBroker(SessionQueryStore store, ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository, RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository, JdbcWorkspaceExecutionStore workspaceExecutionStore,
            ToolPublicationStore publications, ToolPublicationDataStore publicationData,
            JdbcTemplate jdbc,
            PlatformTransactionManager manager, SshWorkspaceService ssh,
            ExternalRuntimeClient externalRuntime,
            WorkspacePhysicalTransport externalRuntimeTransport) {
        this(store, properties, bindingRepository, sessionRepository, executionRepository, workspaceExecutionStore,
                publications, publicationData, jdbc, manager, ssh, externalRuntime, externalRuntimeTransport,
                null, null);
    }

    public EmbeddedRuntimeBroker(SessionQueryStore store, ManagedAgentProperties properties,
            RuntimeBindingRepository bindingRepository, RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository, JdbcWorkspaceExecutionStore workspaceExecutionStore,
            ToolPublicationStore publications, ToolPublicationDataStore publicationData,
            JdbcTemplate jdbc,
            PlatformTransactionManager manager, SshWorkspaceService ssh,
            ExternalRuntimeClient externalRuntime,
            WorkspacePhysicalTransport externalRuntimeTransport,
            PersonalWorkerRelayService personalRelay,
            PersonalWorkerWorkspaceService personalWorkspaces) {
        ManagedAgentProperties.RuntimeBroker broker =
                properties.getRuntimeBroker();
        require(broker.getToken(), "Runtime Broker token");
        require(broker.getWorkspaceGeneration(),
                "Runtime Broker workspace generation");
        if (!RuntimeProviderKinds.PERSONAL_WORKER.equals(broker.getProvisioner())) {
            require(broker.getWorkspaceCwd(), "Runtime Broker workspace cwd");
        }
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
        boolean personal = selection.includes(RuntimeProviderKinds.PERSONAL_WORKER);
        if (personal && (personalRelay == null || personalWorkspaces == null)) {
            throw new IllegalStateException("Personal NAT Worker Runtime requires configured relay and workspace services");
        }
        boolean externalProvisioner = ExternalRuntimeKinds.isExternal(broker.getProvisioner());
        PersonalWorkerHttpAdapter pwAdapter = personal
                ? new PersonalWorkerHttpAdapter(
                        WorkerHttpAdapter.fromHttpClient(
                                java.net.http.HttpClient.newBuilder()
                                        .version(java.net.http.HttpClient.Version.HTTP_1_1)
                                        .followRedirects(java.net.http.HttpClient.Redirect.NEVER)
                                        .connectTimeout(Duration.ofSeconds(5))
                                        .build()),
                        personalRelay)
                : null;
        this.personalHttpAdapter = pwAdapter;
        this.personalWorkspaces = personalWorkspaces;
        List<HttpRuntimeTransport> transports = new ArrayList<>();
        List<HttpRuntimeTransport> ownedTransports = new ArrayList<>();
        HttpRuntimeTransport http = null;
        if (pwAdapter != null) {
            http = remote
                    ? new HttpRuntimeTransport(pwAdapter, ssh.connections()::resolveEndpoint)
                    : new HttpRuntimeTransport(pwAdapter);
            transports.add(http);
            ownedTransports.add(http);
        } else if (remote) {
            http = new HttpRuntimeTransport(ssh.connections()::resolveEndpoint);
            transports.add(http);
            ownedTransports.add(http);
        } else if (!externalProvisioner || externalRuntimeTransport == null) {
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
        this.workspaces = workspaceExecutionStore == null ? null
                : new WorkspaceRuntimeResolver(store, workspaceExecutionStore, properties, ssh, externalRegistrations);
        if (this.workspaces != null) {
            // Let the capability hint require the same recorded terminal digest
            // the relay's admission checks, so it never advertises a refused terminal.
            this.workspaces.setBindingRepository(bindingRepository);
            if (personalWorkspaces != null) {
                this.workspaces.setPersonalWorkspaces(personalWorkspaces);
            }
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

            @Override
            public PersonalWorkerRelayPort personalWorker() {
                if (personalRelay == null) {
                    return RuntimeProviderDependencies.super.personalWorker();
                }
                return personalRelay;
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
        WorkspacePhysicalTransport externalWorker = externalProvisioner
                ? dependencies.externalRuntimeTransport().orElse(http)
                : null;
        RuntimeTransport provisionerTransport;
        if (externalWorker != null) {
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
        boolean routeSsh = remote && !RuntimeProviderKinds.SSH_PROCESS.equals(broker.getProvisioner());
        boolean routePersonal = personal && !RuntimeProviderKinds.PERSONAL_WORKER.equals(broker.getProvisioner());
        if (routeSsh || routePersonal) {
            RuntimeProvisioner primary = baseProvisioner;
            java.util.LinkedHashMap<String, RuntimeProvisioner> routed = new java.util.LinkedHashMap<>();
            routed.put(primary.kind(), primary);
            try {
                if (routeSsh) {
                    routed.put(RuntimeProviderKinds.SSH_PROCESS,
                            registry.create(RuntimeProviderKinds.SSH_PROCESS, properties, http, dependencies));
                }
                if (routePersonal) {
                    routed.put(RuntimeProviderKinds.PERSONAL_WORKER,
                            registry.create(RuntimeProviderKinds.PERSONAL_WORKER, properties, http, dependencies));
                }
                baseProvisioner = new RoutingRuntimeProvisioner(
                        routed,
                        scope -> {
                            if (personalWorkspaces != null && personalWorkspaces.isPersonalWorkspace(scope)) {
                                return RuntimeProviderKinds.PERSONAL_WORKER;
                            }
                            if (routeSsh && ssh.runtimeStorage(scope) != null) {
                                return RuntimeProviderKinds.SSH_PROCESS;
                            }
                            return primary.kind();
                        },
                        (kind, lease) -> {
                            if (remote && !RuntimeProviderKinds.SSH_PROCESS.equals(kind)) {
                                ssh.connections().registerDirect(lease);
                            }
                        },
                        lease -> {
                            if (remote) {
                                ssh.connections().forget(lease);
                            }
                        });
            } catch (RuntimeException | Error failure) {
                for (RuntimeProvisioner delegate : routed.values()) {
                    delegate.close();
                }
                closeOwnedTransports(ownedTransports);
                throw failure;
            }
        }
        ExternalWorkspaceAcquisitionVerifier workspaceVerifier =
                primaryProvisioner instanceof ExternalWorkspaceAcquisitionVerifier verifier ? verifier
                        : ignored -> CompletableFuture.failedFuture(
                                WorkspaceExecutionStore.unavailable());
        WorkspacePhysicalTransport workerTransport;
        if (externalWorker != null && personal && http != null && externalWorker != http) {
            workerTransport = new RoutingWorkspacePhysicalTransport(externalWorker, http);
        } else {
            workerTransport = externalWorker != null ? externalWorker : http;
        }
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
                || !RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(broker.getProvisioner())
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
        try {
            this.service = new RuntimeBrokerService(resolver, provisioner,
                    transport, bindingRepository, sessionRepository,
                    executionRepository, UUID.randomUUID().toString(), LEASE,
                    LEASE, verifier, v3ResultWindow);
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
                service, store, workspaces, childWorkspaces, ssh, personalWorkspaces, primaryProvisioner,
                extensionBindings, extensionTransport, extensionExecutor);
        // Log the resolved window: a suffix-less config value binds as
        // seconds, so a stale milliseconds-style "1800000" meant as 30
        // minutes shows up here as PT500H.
        LOG.info("Embedded Runtime Broker ready (v3 result window {})",
                v3ResultWindow);
    }

    @Override
    public boolean isEnabled() {
        return coordinator.isEnabled();
    }

    public void configureExtensions(ManagedExtensionPackageService packages) {
        coordinator.configureExtensions(packages);
    }

    @Override
    public void recordPrewarmedDigests(
            com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord binding,
            java.util.Collection<String> digests) {
        coordinator.recordPrewarmedDigests(binding, digests);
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
                ? RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(brokerSettings.getProvisioner())
                        && externalRegistrations != null
                        && service.supportsDrainedStopKind(RuntimeProviderKinds.EXTERNAL_WORKSPACE)
                : supportsWorkspaceClose();
    }

    @Override
    public boolean supportsWorkspaceContextChange(ContextBinding binding) {
        return coordinator.supportsWorkspaceContextChange(binding);
    }

    @Override
    public boolean supportsWorkspaceClose(ContextBinding binding) {
        if (binding != null
                && personalWorkspaces != null
                && personalWorkspaces.isPersonalBinding(binding)) {
            return personalWorkspaces.enabled();
        }
        if (RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(brokerSettings.getProvisioner())) {
            if (binding == null || externalRegistrations == null || jdbc == null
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
        if (!(primaryProvisioner instanceof com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoverySupport external)) {
            throw new RuntimeBrokerException(409,
                    "external_workspace_retirement_unavailable",
                    "External Workspace retirement is unavailable", false);
        }
        external.validateTerminalOriginal(binding);
    }

    @Override
    public java.util.Map<String, Object> externalRecoveryProviderRequest(
            com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord binding) {
        if (!(primaryProvisioner instanceof com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoverySupport external)) {
            throw new RuntimeBrokerException(409,
                    "external_workspace_recovery_unavailable",
                    "External Workspace recovery is unavailable", false);
        }
        return external.recoveryProviderRequest(binding);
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
        if (externalShellProducer != null) {
            externalShellProducer.close();
        }
        extensionExecutor.shutdownNow();
        closeOwnedTransports(ownedHttpTransports);
        if (childWorkspaces != null) {
            childWorkspaces.git().close();
        }
        if (personalHttpAdapter != null) {
            personalHttpAdapter.close();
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

    @Override
    public CompletionStage<Boolean> releaseLostBinding(String bindingId, long generation) {
        if (service == null) {
            return CompletableFuture.completedFuture(false);
        }
        return service.recoverBinding(bindingId, generation)
                .thenApply(record -> record != null
                        && record.getState()
                                == com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord.State.RELEASED);
    }

    /** The workspace ID this Broker resolves, which the Session Store shares. */
    public static String workspaceId(ManagedAgentProperties.RuntimeBroker broker) {
        return resolveWorkspaceId(broker, resolveWorkspaceCwd(broker));
    }

    private static String resolveWorkspaceCwd(
            ManagedAgentProperties.RuntimeBroker broker) {
        if (RuntimeProviderKinds.PERSONAL_WORKER.equals(broker.getProvisioner())
                && StringUtils.isBlank(broker.getWorkspaceCwd())) {
            return "/personal-worker";
        }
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
        if (RuntimeProviderKinds.PERSONAL_WORKER.equals(broker.getProvisioner())
                && StringUtils.isBlank(configured)) {
            return "personal-worker";
        }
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
