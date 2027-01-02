package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.adapters.workspace.ChildWorktreeGit;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class EmbeddedRuntimeBrokerTest {
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.MethodSource("externalTransports")
    void externalTransportIsSharedByWorkspaceOperationsAndPublication(
            com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport transport) throws Exception {
        var properties = properties();
        var settings = properties.getRuntimeBroker();
        settings.setProvisioner("external-workspace");
        settings.setIsolationClass("session");
        settings.setExternalProviderId("provider");
        settings.setWorkspaceId("workspace-session");
        settings.setWorkspaceCwd("/worker/workspace");
        properties.getHarness().setEnabled(true);
        properties.getToolPublication().setEnabled(true);
        try (EmbeddedRuntimeBroker broker = transportBroker(properties, transport)) {
            var actual = ReflectionTestUtils.getField(broker.service(), "transport");
            assertThat(actual).isInstanceOf(com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeTransport.class);
            assertThat(ReflectionTestUtils.getField(actual, "delegate")).isSameAs(transport);
            assertThat(ReflectionTestUtils.getField(broker, "externalShellProducer")).extracting("transport").isSameAs(transport);
        }
    }

    private static java.util.stream.Stream<com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport> externalTransports() {
        return java.util.stream.Stream.of(mock(com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport.class),
                mock(HttpRuntimeTransport.class));
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"static", "local-process"})
    void externalTransportDoesNotReplaceNonExternalProviderTransport(String provisioner,
            @org.junit.jupiter.api.io.TempDir Path tempDir)
            throws Exception {
        var properties = properties();
        properties.getRuntimeBroker().setProvisioner(provisioner);
        if ("local-process".equals(provisioner)) {
            properties.getRuntimeBroker().setWorkspaceId("");
            properties.getRuntimeBroker().setStateDirectory(tempDir.resolve("runtime-state").toString());
            properties.getRuntimeBroker().setNodeExecutable("node");
            properties.getRuntimeBroker().setWorkerEntry("worker.js");
            properties.getRuntimeBroker().setDurableLocalProcess(false);
        }
        var transport = mock(com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport.class);
        try (EmbeddedRuntimeBroker broker = transportBroker(properties, transport)) {
            var actual = ReflectionTestUtils.getField(broker.service(), "transport");
            assertThat(ReflectionTestUtils.getField(actual, "delegate"))
                    .isNotSameAs(transport).isInstanceOf(HttpRuntimeTransport.class);
        }
        org.mockito.Mockito.verifyNoInteractions(transport);
    }

    @Test
    void stepCallBackstopExceedsEveryShippedCalleeWait() {
        // The never-answering step backstop is twice the operation lease; it
        // must stay above the provisioner and transport declared waits, or a
        // slow-but-healthy runtime is cut mid-wait and never converges.
        long stepCallTimeoutMillis = EmbeddedRuntimeBroker.LEASE.toMillis() * 2;
        assertThat(stepCallTimeoutMillis)
                .isGreaterThan(com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisioner.READY_TIMEOUT.toMillis());
        assertThat(stepCallTimeoutMillis)
                .isGreaterThan(com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport.REQUEST_TIMEOUT.toMillis());
    }

    private static final String SESSION_ID =
            "550e8400-e29b-41d4-a716-446655440000";

    @Test
    void usesDurableLocalProvisioningByDefault() {
        assertThat(new ManagedAgentProperties().getRuntimeBroker().isDurableLocalProcess()).isTrue();
        assertThat(new ManagedAgentProperties().getRuntimeBroker().isTrustedLocalRebootRecovery()).isTrue();
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {false, true})
    void rebootRecoveryRequiresDurableLocalProvisioning(boolean local) throws Exception {
        var properties = properties();
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(true);
        properties.getRuntimeBroker().setDurableLocalProcess(!local);
        if (local) {
            properties.getRuntimeBroker().setProvisioner("local-process");
            properties.getRuntimeBroker().setWorkspaceId("");
        }
        assertThatThrownBy(() -> broker(mock(ManagedAgentStore.class), properties))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("requires durable local-process")
                .hasMessageContaining("QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY")
                .hasMessageContaining(local ? "enable durable local-process" : "configured: static");
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {false, true})
    void recoveryDirectoryCannotBeInsideLegacyOrManagedWorkspace(boolean managed,
            @org.junit.jupiter.api.io.TempDir Path root) throws Exception {
        ManagedAgentProperties properties = properties();
        var config = properties.getRuntimeBroker();
        config.setProvisioner("local-process");
        config.setWorkspaceId("");
        Path workspace = java.nio.file.Files.createDirectory(root.resolve("workspace")).toRealPath();
        config.setWorkspaceCwd(workspace.toString());
        config.setDurableLocalProcess(true);
        config.setNodeExecutable("node");
        config.setWorkerEntry("worker.js");
        Path storage = managed ? java.nio.file.Files.createDirectory(root.resolve("storage")).toRealPath() : workspace;
        if (managed) {
            config.setWorkspaceMounts(java.util.List.of(new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                    "tenant", "storage", storage.toString())));
        }
        config.setStateDirectory(storage.resolve("recovery").toString());
        assertThatThrownBy(() -> broker(mock(ManagedAgentStore.class), properties))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("outside Workspace roots")
                .hasMessageContaining("QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY");
    }

    @Test
    void resolvesTenantFromTheSessionStore() throws Exception {
        ManagedAgentStore store = mock(ManagedAgentStore.class);
        when(store.findSessionById(SESSION_ID)).thenReturn(
                Optional.of(new SessionRecord("tenant-a", SESSION_ID,
                        "qwen-code", null, "ACTIVE",
                        null, null, 0, 0, 1, 1, null, 0)));
        ManagedAgentProperties properties = properties();

        try (EmbeddedRuntimeBroker broker = broker(store, properties)) {
            broker.warm(SESSION_ID).toCompletableFuture().join();
            verify(store).findSessionById(SESSION_ID);
        }
    }

    @Test
    void observeReusesFreshWarmObservationAndEvictsOnDigestInvalidation() throws Exception {
        ManagedAgentStore store = mock(ManagedAgentStore.class);
        when(store.findSessionById(SESSION_ID)).thenReturn(
                Optional.of(new SessionRecord("tenant-a", SESSION_ID,
                        "qwen-code", null, "ACTIVE",
                        null, null, 0, 0, 1, 1, null, 0)));
        ManagedAgentProperties properties = properties();
        var settings = properties.getRuntimeBroker();
        settings.setProvisioner("external-scratch");
        settings.setIsolationClass("session");
        settings.setExternalProviderId("provider");
        settings.setExternalProviderUrl("http://provider.invalid/api");
        settings.setExternalProviderToken("provider-token");
        ExternalRuntimeClient externalClient = mock(ExternalRuntimeClient.class);
        when(externalClient.provision(any())).thenAnswer(invocation -> {
            Map<String, Object> request = invocation.getArgument(0);
            return CompletableFuture.completedFuture(Map.of(
                    "protocolVersion", 1,
                    "handle", request.get("handle")));
        });
        when(externalClient.observe(any())).thenReturn(CompletableFuture.completedFuture(Map.of(
                "protocolVersion", 1,
                "state", "RUNNING",
                "endpoint", "http://127.0.0.1:4100")));
        WorkspacePhysicalTransport transport = mock(WorkspacePhysicalTransport.class);
        when(transport.attest(any(RuntimeLease.class), any(RuntimeProvisionRequest.class), any(RuntimeProvisionSeed.class)))
                .thenAnswer(invocation -> {
                    RuntimeProvisionRequest request = invocation.getArgument(1);
                    RuntimeProvisionSeed seed = invocation.getArgument(2);
                    return CompletableFuture.completedFuture(new RuntimeAttestation(
                            seed.getProvisionalRuntimeId(),
                            seed.getGatewayIncarnation(),
                            seed.getLeaseId(),
                            seed.getEpoch(),
                            request.getScope(),
                            seed.getProvisionRequestId()));
                });
        AtomicInteger environmentProbes = new AtomicInteger();
        when(transport.observeWorkerEnvironment(any(RuntimeBindingRecord.class))).thenAnswer(invocation -> {
            int call = environmentProbes.incrementAndGet();
            return CompletableFuture.completedFuture(Map.of(
                    "platform", "linux",
                    "arch", "arm64",
                    "osVersion", "Linux 6.8." + call));
        });

        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:embedded-observe-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        try (EmbeddedRuntimeBroker broker = new EmbeddedRuntimeBroker(
                store,
                properties,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source),
                null,
                null,
                null,
                null,
                null,
                null,
                externalClient,
                transport)) {
            broker.warm(SESSION_ID).toCompletableFuture().join();
            RuntimeBindingRecord warmed = broker.service()
                    .findBindingForHarnessSession("tenant-a", SESSION_ID)
                    .toCompletableFuture()
                    .join();
            assertThat(broker.service().isBindingWarm(warmed)).isTrue();

            assertThat(broker.observe(warmed)).containsEntry("osVersion", "Linux 6.8.1");
            assertThat(broker.observe(warmed)).containsEntry("osVersion", "Linux 6.8.1");
            assertThat(environmentProbes.get()).isEqualTo(1);

            broker.invalidateConfirmedDigests(warmed.getLease().getLeaseId());
            assertThat(broker.observe(warmed)).containsEntry("osVersion", "Linux 6.8.2");
            assertThat(broker.observe(warmed)).containsEntry("osVersion", "Linux 6.8.2");
            assertThat(environmentProbes.get()).isEqualTo(2);

            broker.service().configureConfirmFreshness(Duration.ZERO);
            assertThat(broker.service().isBindingWarm(warmed)).isFalse();
            assertThat(broker.observe(warmed)).containsEntry("osVersion", "Linux 6.8.3");
            assertThat(broker.observe(warmed)).containsEntry("osVersion", "Linux 6.8.4");
            assertThat(environmentProbes.get()).isEqualTo(4);
        }
    }

    @Test
    void boundSessionCannotResolveTheGlobalRuntimeWorkspace()
            throws Exception {
        ManagedAgentStore store = mock(ManagedAgentStore.class);
        ContextBinding binding = new ContextBinding("tenant-a", "ws-a", 1,
                "storage-a", ".", "config-a", 1);
        when(store.findSessionById(SESSION_ID)).thenReturn(Optional.of(
                new SessionRecord("tenant-a", SESSION_ID, "qwen-code",
                        null, null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null,
                        0, binding, "yolo", "hosted-workspace-files/1")));
        try (EmbeddedRuntimeBroker broker = broker(store, properties())) {
            assertThatThrownBy(() -> broker.warm(SESSION_ID)
                    .toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .satisfies(error -> assertThat(
                            ((RuntimeBrokerException) error.getCause())
                                    .getCode())
                            .isEqualTo("workspace_unavailable"));
        }
    }

    @Test
    void derivesWorkspaceIdWhenItIsNotConfigured() throws Exception {
        ManagedAgentProperties properties = properties();
        properties.getRuntimeBroker().setProvisioner("local-process");
        properties.getRuntimeBroker().setWorkspaceId("");

        assertThatThrownBy(() -> broker(mock(ManagedAgentStore.class),
                properties))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("state directory");
    }

    @Test
    void rejectsMismatchedLocalProcessWorkspaceId() throws Exception {
        ManagedAgentProperties properties = properties();
        properties.getRuntimeBroker().setProvisioner("local-process");
        properties.getRuntimeBroker().setWorkspaceId("wrong-workspace");

        assertThatThrownBy(() -> broker(mock(ManagedAgentStore.class),
                properties))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("canonical workspace path hash");
    }

    @Test
    void closingTheBrokerClosesTheBrokerService() throws Exception {
        EmbeddedRuntimeBroker broker = broker(mock(ManagedAgentStore.class),
                properties());

        broker.close();

        assertThatThrownBy(() -> broker.warm(SESSION_ID))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("closed");
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"CLOSING",
            "CLOSED", "ARCHIVING", "ARCHIVED", "DELETING", "DELETED"})
    void unboundLifecycleClosedSessionsAreFencedByTheDurableRow(String status)
            throws Exception {
        ManagedAgentStore store = mock(ManagedAgentStore.class);
        // No in-process drain entry: the resolver must reject every
        // closed-or-closing row durably, so the retired set no longer grows
        // on the lifecycle path and the fence survives restarts.
        when(store.findSessionById(SESSION_ID)).thenReturn(
                Optional.of(new SessionRecord("tenant-a", SESSION_ID,
                        "qwen-code", null, status, null, null, 0, 0, 1,
                        1, null, 0)));
        try (EmbeddedRuntimeBroker broker = broker(store, properties())) {
            assertThatThrownBy(() -> broker.warm(SESSION_ID)
                    .toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .satisfies(error -> assertThat(
                            ((RuntimeBrokerException) error.getCause())
                                    .getCode())
                            .isEqualTo("runtime_broker_session_closed"));
        }
    }

    @Test
    void drainDuringSettleStillFencesTheWarm() throws Exception {
        ManagedAgentStore store = mock(ManagedAgentStore.class);
        // deliver() settles before completing the operation, so drain() reads
        // the row while it is still CLOSING and must not count on the
        // in-process set: the durable fence has to refuse the warm.
        when(store.findSessionById(SESSION_ID)).thenReturn(
                Optional.of(new SessionRecord("tenant-a", SESSION_ID,
                        "qwen-code", null, "CLOSING", null, null, 0, 0, 1,
                        1, null, 0)));
        try (EmbeddedRuntimeBroker broker = broker(store, properties())) {
            broker.drain(SESSION_ID).toCompletableFuture().join();
            assertThatThrownBy(() -> broker.warm(SESSION_ID)
                    .toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .satisfies(error -> assertThat(
                            ((RuntimeBrokerException) error.getCause())
                                    .getCode())
                            .isEqualTo("runtime_broker_session_closed"));
        }
    }

    @Test
    void drainRetiresASessionWhoseRowIsGone() throws Exception {
        ManagedAgentStore store = mock(ManagedAgentStore.class);
        // A vanished row is the one state the durable fence cannot cover;
        // the in-process entry keeps the closed refusal instead of the
        // not-owned one.
        when(store.findSessionById(SESSION_ID)).thenReturn(Optional.empty());
        try (EmbeddedRuntimeBroker broker = broker(store, properties())) {
            broker.drain(SESSION_ID).toCompletableFuture().join();
            assertThatThrownBy(() -> broker.warm(SESSION_ID)
                    .toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .satisfies(error -> assertThat(
                            ((RuntimeBrokerException) error.getCause())
                                    .getCode())
                            .isEqualTo("runtime_broker_session_closed"));
        }
    }

    @Test
    void drainLeavesAnActiveSessionWarmable() throws Exception {
        ManagedAgentStore store = mock(ManagedAgentStore.class);
        when(store.findSessionById(SESSION_ID)).thenReturn(
                Optional.of(new SessionRecord("tenant-a", SESSION_ID,
                        "qwen-code", null, "ACTIVE", null, null, 0, 0, 1,
                        1, null, 0)));
        try (EmbeddedRuntimeBroker broker = broker(store, properties())) {
            broker.drain(SESSION_ID).toCompletableFuture().join();
            broker.warm(SESSION_ID).toCompletableFuture().join();
        }
    }

    @Test
    void drainStillRetiresAClosedSessionInProcess() throws Exception {
        ManagedAgentStore store = mock(ManagedAgentStore.class);
        when(store.findSessionById(SESSION_ID)).thenReturn(
                Optional.of(new SessionRecord("tenant-a", SESSION_ID,
                        "qwen-code", null, "CLOSED", null, null, 0, 0, 1,
                        1, null, 0)));
        try (EmbeddedRuntimeBroker broker = broker(store, properties())) {
            // The durable row fences CLOSED, so drain() adds no in-process
            // entry for it; the re-warm still refuses.
            broker.drain(SESSION_ID).toCompletableFuture().join();
            assertThatThrownBy(() -> broker.warm(SESSION_ID)
                    .toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .satisfies(error -> assertThat(
                            ((RuntimeBrokerException) error.getCause())
                                    .getCode())
                            .isEqualTo("runtime_broker_session_closed"));
        }
    }

    @Test
    void releaseStillSettlesAnUnboundClosedSession() throws Exception {
        ManagedAgentStore store = mock(ManagedAgentStore.class);
        when(store.findSessionById(SESSION_ID)).thenReturn(
                Optional.of(new SessionRecord("tenant-a", SESSION_ID,
                        "qwen-code", null, "CLOSED", null, null, 0, 0, 1,
                        1, null, 0)));
        ManagedAgentProperties properties = properties();
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:embedded-release-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        seedReleasedSession(sessions, bindings, properties);
        try (EmbeddedRuntimeBroker broker = new EmbeddedRuntimeBroker(store,
                properties, bindings, sessions,
                new JdbcToolExecutionRepository(source))) {
            // The admission fence refuses new work on a closed Session, but
            // release is teardown: it must still resolve the Session's scope
            // so an already-released Runtime Session answers idempotently.
            assertThat(broker.service().release(SESSION_ID, RUNTIME_ID)
                    .toCompletableFuture().join()).isTrue();
        }
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"CLOSING",
            "CLOSED", "ARCHIVING", "ARCHIVED", "DELETING", "DELETED"})
    void acquireOfANewRuntimeSessionIsFencedLikeWarm(String status)
            throws Exception {
        ManagedAgentStore store = mock(ManagedAgentStore.class);
        when(store.findSessionById(SESSION_ID)).thenReturn(
                Optional.of(new SessionRecord("tenant-a", SESSION_ID,
                        "qwen-code", null, status, null, null, 0, 0, 1,
                        1, null, 0)));
        try (EmbeddedRuntimeBroker broker = broker(store, properties())) {
            // A Runtime Session this process does not hold would provision a
            // Runtime, which is new work on a closed Session.
            assertThatThrownBy(() -> broker.service().acquire(SESSION_ID,
                    RUNTIME_ID, "bootstrap").toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .satisfies(error -> assertThat(
                            ((RuntimeBrokerException) error.getCause())
                                    .getCode())
                            .isEqualTo("runtime_broker_session_closed"));
        }
    }

    @Test
    void reconcileStillAnswersAnUnknownExecutionOfAClosedSession()
            throws Exception {
        ManagedAgentStore store = mock(ManagedAgentStore.class);
        when(store.findSessionById(SESSION_ID)).thenReturn(
                Optional.of(new SessionRecord("tenant-a", SESSION_ID,
                        "qwen-code", null, "CLOSED", null, null, 0, 0, 1,
                        1, null, 0)));
        ManagedAgentProperties properties = properties();
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:embedded-reconcile-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        seedReleasedSession(sessions, bindings, properties);
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(source);
        String digest = "sha256:" + "b".repeat(64);
        ToolExecutionRecord prepared = ToolExecutionRecord.prepared("call-1",
                "idem-1", "binding-1", 1, SESSION_ID, RUNTIME_ID, "turn-1",
                "tool-call-1", digest,
                Map.of("sessionId", RUNTIME_ID, "promptId", "turn-1",
                        "callId", "tool-call-1", "argsDigest", digest));
        executions.findOrCreate(prepared);
        ToolExecutionRecord claimed = executions.claimDispatch("call-1",
                "owner-1", Duration.ofMinutes(5));
        assertThat(executions.compareAndSet(claimed, claimed.withUnknown(),
                "owner-1", claimed.getDispatchGeneration())).isNotNull();
        try (EmbeddedRuntimeBroker broker = new EmbeddedRuntimeBroker(store,
                properties, bindings, sessions, executions)) {
            // The reconcile of an UNKNOWN outcome is evidence work after
            // the close: the fence must not answer it, so the path still
            // resolves the Session's scope, and the binding check reports
            // the execution's recorded generation as unanswerable — the
            // binding it was dispatched to is gone from this Broker.
            RuntimeBrokerService service = serviceOf(broker);
            assertThatThrownBy(() -> service.reconcileExecution(SESSION_ID,
                    RUNTIME_ID, "call-1").toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class)
                    .satisfies(error -> assertThat(
                            ((RuntimeBrokerException) error.getCause())
                                    .getCode())
                            .isEqualTo(
                                    "runtime_execution_evidence_unavailable"));
        }
    }

    @Test
    void constructsAnExternalScratchProvisionerForAValidConfiguration()
            throws Exception {
        ManagedAgentProperties properties = properties();
        properties.getRuntimeBroker().setProvisioner(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH);
        properties.getRuntimeBroker().setIsolationClass("session");
        properties.getRuntimeBroker().setExternalProviderUrl("http://127.0.0.1:9");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");

        try (EmbeddedRuntimeBroker broker = broker(mock(ManagedAgentStore.class),
                properties)) {
            assertThat(provisionerOf(broker).kind())
                    .isEqualTo(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH);
        }
    }

    @Test
    void externalCloseCapabilityContainsRegistrationDriftAndReadFailure() throws Exception {
        var source = new org.springframework.jdbc.datasource.DriverManagerDataSource(
                "jdbc:h2:mem:external-capability-" + java.util.UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        var manager = new org.springframework.jdbc.datasource.DataSourceTransactionManager(source);
        var registrations = new com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore(jdbc, manager);
        registrations.registerExternalStorage("tenant", "register",
                new com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration(
                        new com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity("provider", "physical", 1),
                        new com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias("workspace", "/alias/workspace", "/remote/workspace")));
        new com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore(jdbc, manager)
                .materialize("tenant", "workspace", "Name", "actor", "materialize", null);
        var properties = properties();
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setIsolationClass("session");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setExternalProviderUrl("http://127.0.0.1:9");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        var context = new ContextBinding("tenant", "workspace", 1, "workspace", ".", "config", 1);
        try (var broker = new EmbeddedRuntimeBroker(mock(ManagedAgentStore.class), properties,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source), null, null, null, jdbc, manager)) {
            assertThat(broker.supportsWorkspaceClose(context)).isTrue();
            jdbc.update("UPDATE ma_storage SET registration_revision = 2");
            assertThat(broker.supportsWorkspaceClose(context)).isFalse();
            jdbc.execute("DROP TABLE ma_storage");
            assertThat(broker.supportsWorkspaceClose(context)).isFalse();
        }
    }

    @Test
    void refusesAnExternalScratchConfigurationWithoutAProviderUrl()
            throws Exception {
        ManagedAgentProperties properties = properties();
        properties.getRuntimeBroker().setProvisioner(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH);
        properties.getRuntimeBroker().setIsolationClass("session");

        assertThatThrownBy(() -> broker(mock(ManagedAgentStore.class),
                properties))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("External Runtime provider URL");
    }

    @Test
    void refusesAV3ResultWindowBelowThePollFloor() throws Exception {
        // An absent value binds as null and a suffix-less one as seconds;
        // every shape below the floor must be refused here rather than
        // degrade each v3 execution later.
        for (java.time.Duration window : new java.time.Duration[] {
                null, java.time.Duration.ZERO, java.time.Duration.ofMillis(-1),
                java.time.Duration.ofMillis(999)}) {
            ManagedAgentProperties properties = properties();
            properties.getRuntimeBroker().setV3ResultWindow(window);

            assertThatThrownBy(() -> broker(mock(ManagedAgentStore.class),
                    properties))
                    .as("window %s", window)
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("v3 result window");
        }
    }

    private static final String RUNTIME_ID =
            "550e8400-e29b-41d4-a716-446655440001";

    private static void seedReleasedSession(
            RuntimeSessionRepository sessions,
            RuntimeBindingRepository bindings,
            ManagedAgentProperties properties) {
        ManagedAgentProperties.RuntimeBroker broker =
                properties.getRuntimeBroker();
        RuntimeScope scope = new RuntimeScope("tenant-a",
                broker.getWorkspaceId(), broker.getWorkspaceGeneration(),
                broker.getWorkspaceCwd(),
                properties.getHarness().getCapabilityDigest(),
                broker.getIsolationClass());
        // persistedSession confirms the historical record's parent binding
        // before it settles anything.
        RuntimeBindingRecord binding = bindings.findOrCreate(
                new RuntimeProvisionRequest(scope, null));
        RuntimeSessionRecord acquiring = new RuntimeSessionRecord(
                new RuntimeSession(SESSION_ID, RUNTIME_ID, "bootstrap",
                        scope),
                binding.getBindingId(), binding.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
        sessions.findOrCreate(acquiring);
        sessions.compareAndSet(acquiring, acquiring.withState(
                RuntimeSessionRecord.State.RELEASED, Instant.now()));
    }

    private static RuntimeBrokerService serviceOf(EmbeddedRuntimeBroker broker)
            throws Exception {
        java.lang.reflect.Field field = EmbeddedRuntimeBroker.class
                .getDeclaredField("service");
        field.setAccessible(true);
        return (RuntimeBrokerService) field.get(broker);
    }

    private static RuntimeProvisioner provisionerOf(EmbeddedRuntimeBroker broker)
            throws Exception {
        java.lang.reflect.Field field = EmbeddedRuntimeBroker.class
                .getDeclaredField("primaryProvisioner");
        field.setAccessible(true);
        return (RuntimeProvisioner) field.get(broker);
    }

    @Test
    void childWorkspacesAreOffByDefaultAndNeedWorkspaceMounts() throws Exception {
        try (EmbeddedRuntimeBroker broker = broker(mock(ManagedAgentStore.class), properties())) {
            assertThat(broker.childWorkspaces()).isNull();
        }
        ManagedAgentProperties enabled = properties();
        enabled.getRuntimeBroker().setChildWorkspacesEnabled(true);
        assertThatThrownBy(() -> broker(mock(ManagedAgentStore.class), enabled))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Child Workspaces require Workspace mounts");
    }

    @Test
    @org.junit.jupiter.api.condition.DisabledOnOs(org.junit.jupiter.api.condition.OS.WINDOWS)
    void childWorkspaceProviderAnswersTheVerifiedMountAndRefusesAMissingGit(
            @org.junit.jupiter.api.io.TempDir Path temp) throws Exception {
        Path storage = java.nio.file.Files.createDirectory(temp.toRealPath().resolve("storage"));
        ManagedAgentProperties properties = mountedProperties(storage);
        properties.getRuntimeBroker().setStateDirectory(temp.toRealPath().resolve("state").toString());
        properties.getRuntimeBroker().setChildWorkspaceGit("qwen-no-such-git");
        assertThatThrownBy(() -> mountedBroker(properties))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("need Git");
        properties.getRuntimeBroker().setChildWorkspaceGit("git");
        var probe = new ChildWorktreeGit("git",
                java.time.Duration.ofSeconds(30));
        try {
            probe.requireSupportedVersion();
        } catch (IllegalStateException error) {
            org.junit.jupiter.api.Assumptions.assumeTrue(false, error.getMessage());
        } finally {
            probe.close();
        }
        try (EmbeddedRuntimeBroker broker = mountedBroker(properties)) {
            var provider = broker.childWorkspaces();
            assertThat(provider).isNotNull();
            ContextBinding binding = new ContextBinding("tenant", "workspace", 1, "storage", ".", "config", 1);
            assertThat(provider.storageRoot(binding)).isEqualTo(storage);
            assertThatThrownBy(() -> provider.storageRoot(new ContextBinding("tenant", "workspace", 1,
                    "other", ".", "config", 1)))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
            // A mount replaced after boot is not the administrator's mount.
            Path elsewhere = java.nio.file.Files.createDirectory(temp.toRealPath().resolve("elsewhere"));
            java.nio.file.Files.delete(storage);
            java.nio.file.Files.createSymbolicLink(storage, elsewhere);
            assertThatThrownBy(() -> provider.storageRoot(binding))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        }
    }

    private static ManagedAgentProperties mountedProperties(Path storage) throws Exception {
        ManagedAgentProperties properties = properties();
        var config = properties.getRuntimeBroker();
        config.setProvisioner("local-process");
        config.setIsolationClass("session");
        config.setWorkspaceId("");
        config.setDurableLocalProcess(false);
        config.setNodeExecutable("node");
        config.setWorkerEntry("worker.js");
        config.setWorkspaceMounts(java.util.List.of(new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                "tenant", "storage", storage.toString())));
        config.setChildWorkspacesEnabled(true);
        return properties;
    }

    private static EmbeddedRuntimeBroker mountedBroker(ManagedAgentProperties properties) {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:embedded-mounted-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return new EmbeddedRuntimeBroker(mock(ManagedAgentStore.class), properties,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source),
                mock(JdbcWorkspaceExecutionStore.class));
    }

    private static EmbeddedRuntimeBroker transportBroker(ManagedAgentProperties properties,
            com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport transport) {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:embedded-transport-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        return new EmbeddedRuntimeBroker(mock(ManagedAgentStore.class), properties, bindings,
                new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source),
                mock(JdbcWorkspaceExecutionStore.class),
                mock(com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore.class),
                mock(com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore.class),
                new org.springframework.jdbc.core.JdbcTemplate(source),
                new org.springframework.jdbc.datasource.DataSourceTransactionManager(source), null,
                mock(ExternalRuntimeClient.class), transport);
    }

    private static ManagedAgentProperties properties() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setCapabilityDigest("sha256:"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        ManagedAgentProperties.RuntimeBroker broker =
                properties.getRuntimeBroker();
        broker.setToken("broker-token");
        broker.setProvisioner("static");
        broker.setTrustedLocalRebootRecovery(false);
        broker.setWorkspaceId("workspace");
        broker.setWorkspaceGeneration("generation");
        broker.setWorkspaceCwd(Path.of(".").toRealPath().toString());
        broker.setIsolationClass("workspace");
        broker.setStaticEndpoint("http://127.0.0.1:9");
        broker.setStaticToken("runtime-token");
        return properties;
    }

    private static EmbeddedRuntimeBroker broker(ManagedAgentStore store,
            ManagedAgentProperties properties) {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:embedded-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return new EmbeddedRuntimeBroker(store, properties,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source));
    }
}
