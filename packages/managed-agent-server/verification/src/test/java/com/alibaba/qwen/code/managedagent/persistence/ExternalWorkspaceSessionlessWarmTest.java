package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.file.Path;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ExternalWorkspaceSessionlessWarmTest {
    private static final String TENANT = "tenant";
    private static final String OWNER = "owner-user";
    private static final String PROVIDER = "provider";
    private static final String MOUNT_ROOT = "/worker/workspace";
    private final ObjectMapper json = new ObjectMapper();
    private DataSource dataSource;
    private ManagedSchemaJdbcTemplate jdbc;
    private DataSourceTransactionManager txManager;
    private ExternalStorageRegistrationStore registrations;
    private ExternalWorkspaceMaterializationStore materializations;
    private ExternalWorkspaceRegistrationService registrationService;
    private JdbcManagedWorkspaceRegistry registry;
    private JdbcWorkspaceExecutionStore executionStore;
    private ManagedAgentStore agentStore;
    private JdbcRuntimeBindingRepository bindingRepository;
    private JdbcRuntimeSessionRepository sessionRepository;
    private JdbcToolExecutionRepository executionRepository;
    private ManagedAgentProperties properties;
    private RecordingExternalClient externalClient;
    private AtomicInteger stopCalls;
    private EmbeddedRuntimeBroker broker;

    DataSource source() {
        return new DriverManagerDataSource("jdbc:h2:mem:external-sessionless-warm-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    @BeforeEach
    void setUp() throws Exception {
        dataSource = source();
        ManagedSchema.initialize(dataSource);
        jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        txManager = new DataSourceTransactionManager(dataSource);
        registrations = new ExternalStorageRegistrationStore(jdbc, txManager);
        materializations = new ExternalWorkspaceMaterializationStore(jdbc, txManager);
        registrationService = new ExternalWorkspaceRegistrationService(registrations, materializations);
        registry = new JdbcManagedWorkspaceRegistry(jdbc);
        properties = externalWorkspaceProperties();
        executionStore = new JdbcWorkspaceExecutionStore(jdbc, txManager);
        ReflectionTestUtils.setField(executionStore, "externalAdmission", registry);
        agentStore = VerificationFixtures.managedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, new SdkHarnessRules());
        bindingRepository = new JdbcRuntimeBindingRepository(
                dataSource, new AesGcmSecretProtector("test", new byte[32]));
        sessionRepository = new JdbcRuntimeSessionRepository(dataSource);
        executionRepository = new JdbcToolExecutionRepository(dataSource, bindingRepository);
        externalClient = new RecordingExternalClient();
        stopCalls = new AtomicInteger();
        broker = new EmbeddedRuntimeBroker(
                agentStore, properties, bindingRepository, sessionRepository, executionRepository,
                executionStore, null, null, jdbc, txManager, null, externalClient, stubTransport());
        wireExternalFilesAdmission(registry, properties, registrations, broker);
    }

    @AfterEach
    void tearDown() {
        if (broker != null) {
            broker.close();
        }
    }

    @Test
    void warmsRegisteredSharedWorkspaceWithoutSessionAndSubsequentSessionsReuseBinding() {
        String workspaceId = "ws-shared";
        registerAndMaterialize(workspaceId, "workspace", OWNER);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Integer.class)).isZero();

        RuntimeBindingRecord warmed = broker.service()
                .warmExternalWorkspace(TENANT, workspaceId, 1L, OWNER)
                .toCompletableFuture().join();

        assertThat(warmed.getState()).isEqualTo(RuntimeBindingRecord.State.READY);
        assertThat(warmed.getLease()).isNotNull();
        assertThat(warmed.getAttestationGeneration()).isGreaterThan(0);
        assertThat(warmed.getRequest().getProvisionerKind()).isEqualTo("external-workspace");
        assertThat(warmed.getRequest().getStorageId()).isEqualTo(workspaceId);
        assertThat(warmed.getRequest().getIsolationKey()).isNull();
        assertThat(warmed.getRequest().getScope().getIsolationClass()).isEqualTo("workspace");
        assertThat(warmed.getRequest().getScope().getCapabilityDigest())
                .isEqualTo(WorkspaceExecutionProfile.CAPABILITY_DIGEST);
        assertThat(externalClient.provisions).hasSize(1);
        @SuppressWarnings("unchecked")
        Map<String, Object> boot = (Map<String, Object>) externalClient.provisions.getFirst().get("boot");
        assertThat(boot)
                .containsEntry("tenantId", TENANT)
                .containsEntry("workspaceId", workspaceId)
                .containsEntry("workspaceGeneration", "1")
                .containsEntry("mountRoot", MOUNT_ROOT)
                .containsEntry("isolationClass", "workspace")
                .containsEntry("capabilityDigest", WorkspaceExecutionProfile.CAPABILITY_DIGEST);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Integer.class)).isZero();

        // A second sessionless warm reuses the same READY binding without re-provisioning.
        RuntimeBindingRecord confirmed = broker.service()
                .warmExternalWorkspace(TENANT, workspaceId, 1L, OWNER)
                .toCompletableFuture().join();
        assertThat(confirmed.getBindingId()).isEqualTo(warmed.getBindingId());
        assertThat(confirmed.getGeneration()).isEqualTo(warmed.getGeneration());
        assertThat(externalClient.provisions).hasSize(1);

        // First and second Sessions on the same Workspace reuse the exact pre-warmed binding.
        String firstSession = createExternalFilesSession(workspaceId, OWNER, "agents/a/s1", "k-s1");
        RuntimeBindingRecord sessionWarm = broker.service().warm(firstSession).toCompletableFuture().join();
        assertThat(sessionWarm.getBindingId()).isEqualTo(warmed.getBindingId());
        assertThat(sessionWarm.getGeneration()).isEqualTo(warmed.getGeneration());

        var firstAcquired = broker.service()
                .acquire(firstSession, "rt-1", "bootstrap", null, "claim-1")
                .toCompletableFuture().join();
        assertThat(firstAcquired.getBindingId()).isEqualTo(warmed.getBindingId());
        assertThat(firstAcquired.getRuntimeGeneration()).isEqualTo(warmed.getGeneration());

        String secondSession = createExternalFilesSession(workspaceId, OWNER, "agents/a/s2", "k-s2");
        var secondAcquired = broker.service()
                .acquire(secondSession, "rt-2", "bootstrap", null, "claim-2")
                .toCompletableFuture().join();
        assertThat(secondAcquired.getBindingId()).isEqualTo(warmed.getBindingId());
        assertThat(secondAcquired.getRuntimeGeneration()).isEqualTo(warmed.getGeneration());
        assertThat(externalClient.provisions).hasSize(1);
    }

    @Test
    @SuppressWarnings("unchecked")
    void warmsSharedExternalWorkspaceWithDeveloperDigestWhenExternalExecutionIsConfigured() {
        String workspaceId = "ws-shared-ext-enabled";
        registerAndMaterialize(workspaceId, "workspace", OWNER);
        ManagedAgentProperties extProps = externalWorkspaceProperties();
        extProps.getHarness().setWorkspaceShellEnabled(true);
        extProps.getExtensions().setEnabled(true);
        extProps.getManagedExtensions().setEnabled(true);
        extProps.getManagedExtensions().setMode("developer-process-group");
        extProps.getManagedExtensions().setCacheDirectory("/worker/extension-cache");
        extProps.getToolPublication().setEnabled(true);

        var extRegistry = new JdbcManagedWorkspaceRegistry(jdbc);
        var extExecutionStore = new JdbcWorkspaceExecutionStore(jdbc, txManager);
        ReflectionTestUtils.setField(extExecutionStore, "externalAdmission", extRegistry);
        var extAgentStore = VerificationFixtures.managedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {}, extRegistry, extProps, new SdkHarnessRules());
        var extClient = new RecordingExternalClient();
        try (EmbeddedRuntimeBroker extBroker = new EmbeddedRuntimeBroker(
                extAgentStore, extProps, bindingRepository, sessionRepository, executionRepository,
                extExecutionStore, null, null, jdbc, txManager, null, extClient, stubTransport())) {
            wireExternalAdmission(extRegistry, extProps, registrations, extBroker, true);

            RuntimeBindingRecord warmed = extBroker.service()
                    .warmExternalWorkspace(TENANT, workspaceId, 1L, OWNER)
                    .toCompletableFuture().join();

            assertThat(warmed.getState()).isEqualTo(RuntimeBindingRecord.State.READY);
            assertThat(warmed.getRequest().getScope().getCapabilityDigest())
                    .isEqualTo(ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
            assertThat(extClient.provisions).hasSize(1);
            Map<String, Object> boot = (Map<String, Object>) extClient.provisions.getFirst().get("boot");
            assertThat(boot)
                    .containsEntry("isolationClass", "workspace")
                    .containsEntry("capabilityDigest", ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
            assertThat((Map<String, Object>) boot.get("managedExtensions"))
                    .containsEntry("enabled", true)
                    .containsEntry("mode", "developer-process-group")
                    .containsEntry("cacheDirectory", "/worker/extension-cache");

            String sessionId = createWorkspaceSession(
                    extAgentStore, workspaceId, OWNER, "agents/a/ext-s1", "k-ext-s1", WorkspaceToolProfiles.SHELL);
            RuntimeBindingRecord sessionWarm = extBroker.service().warm(sessionId).toCompletableFuture().join();
            assertThat(sessionWarm.getBindingId()).isEqualTo(warmed.getBindingId());
            assertThat(sessionWarm.getGeneration()).isEqualTo(warmed.getGeneration());

            var acquired = extBroker.service()
                    .acquire(sessionId, "rt-ext-1", "bootstrap", null, "claim-ext-1")
                    .toCompletableFuture().join();
            assertThat(acquired.getBindingId()).isEqualTo(warmed.getBindingId());
            assertThat(acquired.getRuntimeGeneration()).isEqualTo(warmed.getGeneration());
            assertThat(extClient.provisions).hasSize(1);

            bindingRepository.requestStorageFence(TENANT, workspaceId, "retire-ext-op");
            extBroker.service()
                    .retireStorageBinding(TENANT, workspaceId, "retire-ext-op",
                            warmed.getBindingId(), warmed.getGeneration())
                    .toCompletableFuture().join();
            RuntimeBindingRecord retired = bindingRepository.findById(warmed.getBindingId());
            assertThat(stopCalls.get()).isEqualTo(1);
            assertThat(retired.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
            assertThat(retired.getDrainReceipt()).isNotNull();
            assertThat(retired.getDrainReceipt().matches(retired)).isTrue();
        }
    }

    @Test
    void refusesSessionlessExternalExecutionWarmWhenHarnessLacksExtensions() {
        String workspaceId = "ws-shared-ext-no-harness";
        registerAndMaterialize(workspaceId, "workspace", OWNER);
        ManagedAgentProperties extProps = externalWorkspaceProperties();
        extProps.getHarness().setWorkspaceShellEnabled(true);
        extProps.getExtensions().setEnabled(true);
        extProps.getManagedExtensions().setEnabled(true);
        extProps.getManagedExtensions().setMode("developer-process-group");
        extProps.getManagedExtensions().setCacheDirectory("/worker/extension-cache");
        extProps.getToolPublication().setEnabled(true);

        var extRegistry = new JdbcManagedWorkspaceRegistry(jdbc);
        var extExecutionStore = new JdbcWorkspaceExecutionStore(jdbc, txManager);
        ReflectionTestUtils.setField(extExecutionStore, "externalAdmission", extRegistry);
        var extAgentStore = VerificationFixtures.managedAgentStore(
                jdbc, json, Clock.systemUTC(), ignored -> {}, extRegistry, extProps, new SdkHarnessRules());
        var extClient = new RecordingExternalClient();
        try (EmbeddedRuntimeBroker extBroker = new EmbeddedRuntimeBroker(
                extAgentStore, extProps, bindingRepository, sessionRepository, executionRepository,
                extExecutionStore, null, null, jdbc, txManager, null, extClient, stubTransport())) {
            wireExternalAdmission(extRegistry, extProps, registrations, extBroker, false);

            assertBrokerFailure(
                    extBroker.service().warmExternalWorkspace(TENANT, workspaceId, 1L, OWNER),
                    409, "workspace_unavailable");
            assertThat(extClient.provisions).isEmpty();
        }
    }

    @Test
    void operatorGrantIsAuthorizedWhileReaderAndUnauthorizedActorsAreRefused() {
        String workspaceId = "ws-grants";
        registerAndMaterialize(workspaceId, "workspace", OWNER);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, ?, ?, 'OPERATOR')", TENANT, workspaceId, "operator-user");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, ?, ?, 'READER')", TENANT, workspaceId, "reader-user");

        assertBrokerFailure(
                broker.service().warmExternalWorkspace(TENANT, workspaceId, 1L, "reader-user"),
                409, "workspace_unavailable");
        assertBrokerFailure(
                broker.service().warmExternalWorkspace(TENANT, workspaceId, 1L, "stranger"),
                409, "workspace_unavailable");
        assertBrokerFailure(
                broker.service().warmExternalWorkspace("other-tenant", workspaceId, 1L, OWNER),
                409, "workspace_unavailable");
        assertThat(externalClient.provisions).isEmpty();

        RuntimeBindingRecord warmed = broker.service()
                .warmExternalWorkspace(TENANT, workspaceId, 1L, "operator-user")
                .toCompletableFuture().join();
        assertThat(warmed.getState()).isEqualTo(RuntimeBindingRecord.State.READY);
        assertThat(externalClient.provisions).hasSize(1);
    }

    @Test
    void refusesNonWorkspaceIsolationEphemeralInactiveGenerationMismatchAndDisabledAdmission() throws Exception {
        registerAndMaterialize("ws-session-only", "session", OWNER);
        assertBrokerFailure(
                broker.service().warmExternalWorkspace(TENANT, "ws-session-only", 1L, OWNER),
                409, "workspace_unavailable");

        registrationService.ensureEphemeralRegistered(TENANT, OWNER, "ephemeral-reg",
                new EphemeralWorkspaceRegistration(PROVIDER, "ws-ephemeral", "/worker/ephemeral", 1),
                "Ephemeral");
        assertBrokerFailure(
                broker.service().warmExternalWorkspace(TENANT, "ws-ephemeral", 1L, OWNER),
                409, "workspace_unavailable");

        registerAndMaterialize("ws-valid", "workspace", OWNER);
        assertBrokerFailure(
                broker.service().warmExternalWorkspace(TENANT, "ws-valid", 2L, OWNER),
                409, "workspace_unavailable");

        jdbc.update("UPDATE ma_workspace SET state = 'REMOVED' WHERE tenant_id = ? AND workspace_id = ?",
                TENANT, "ws-valid");
        assertBrokerFailure(
                broker.service().warmExternalWorkspace(TENANT, "ws-valid", 1L, OWNER),
                409, "workspace_unavailable");
        jdbc.update("UPDATE ma_workspace SET state = 'ACTIVE' WHERE tenant_id = ? AND workspace_id = ?",
                TENANT, "ws-valid");

        // Disabling external workspace files admission closes sessionless warm too.
        properties.getHarness().setWorkspaceFilesEnabled(false);
        assertBrokerFailure(
                broker.service().warmExternalWorkspace(TENANT, "ws-valid", 1L, OWNER),
                409, "workspace_unavailable");
        properties.getHarness().setWorkspaceFilesEnabled(true);
        assertThat(externalClient.provisions).isEmpty();

        // Non-external provisioners (e.g. static) refuse sessionless external workspace warm.
        ManagedAgentProperties staticProps = externalWorkspaceProperties();
        staticProps.getRuntimeBroker().setProvisioner("static");
        staticProps.getRuntimeBroker().setIsolationClass("workspace");
        staticProps.getRuntimeBroker().setWorkspaceId("ws-valid");
        staticProps.getRuntimeBroker().setWorkspaceGeneration("1");
        staticProps.getRuntimeBroker().setWorkspaceCwd(Path.of(".").toRealPath().toString());
        staticProps.getRuntimeBroker().setStaticEndpoint("http://127.0.0.1:9");
        staticProps.getRuntimeBroker().setStaticToken("static-token");
        try (EmbeddedRuntimeBroker staticBroker = new EmbeddedRuntimeBroker(
                agentStore, staticProps, bindingRepository, sessionRepository, executionRepository,
                executionStore, null, null, jdbc, txManager, null, null, null)) {
            assertBrokerFailure(
                    staticBroker.service().warmExternalWorkspace(TENANT, "ws-valid", 1L, OWNER),
                    409, "workspace_unavailable");
        }
    }

    @Test
    void concurrentSessionlessWarmsCoalesceOntoSingleProvision() throws Exception {
        String workspaceId = "ws-concurrent";
        registerAndMaterialize(workspaceId, "workspace", OWNER);
        CountDownLatch enteredProvision = new CountDownLatch(1);
        CountDownLatch releaseProvision = new CountDownLatch(1);
        externalClient.onProvision = () -> {
            enteredProvision.countDown();
            try {
                releaseProvision.await(10, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        };

        try (var pool = Executors.newFixedThreadPool(2)) {
            var first = pool.submit(() -> broker.service()
                    .warmExternalWorkspace(TENANT, workspaceId, 1L, OWNER)
                    .toCompletableFuture().join());
            assertThat(enteredProvision.await(10, TimeUnit.SECONDS)).isTrue();
            var second = pool.submit(() -> broker.service()
                    .warmExternalWorkspace(TENANT, workspaceId, 1L, OWNER)
                    .toCompletableFuture().join());
            releaseProvision.countDown();

            RuntimeBindingRecord left = first.get(15, TimeUnit.SECONDS);
            RuntimeBindingRecord right = second.get(15, TimeUnit.SECONDS);
            assertThat(left.getBindingId()).isEqualTo(right.getBindingId());
            assertThat(left.getGeneration()).isEqualTo(right.getGeneration());
            assertThat(left.getProvisionSeed().getProvisionRequestId())
                    .isEqualTo(right.getProvisionSeed().getProvisionRequestId());
            assertThat(externalClient.provisions).hasSize(1);
        }
    }

    @Test
    void fencedStorageRefusesSessionlessWarmWithWorkspaceMigrating() {
        String workspaceId = "ws-fenced";
        registerAndMaterialize(workspaceId, "workspace", OWNER);
        bindingRepository.requestStorageFence(TENANT, workspaceId, "retire-op");

        assertBrokerFailure(
                broker.service().warmExternalWorkspace(TENANT, workspaceId, 1L, OWNER),
                409, "workspace_migrating");
        assertThat(externalClient.provisions).isEmpty();
    }

    @Test
    void zeroSessionReadyBindingRetiresCleanlyThroughFencedRetirement() {
        String workspaceId = "ws-retire";
        registerAndMaterialize(workspaceId, "workspace", OWNER);

        RuntimeBindingRecord warmed = broker.service()
                .warmExternalWorkspace(TENANT, workspaceId, 1L, OWNER)
                .toCompletableFuture().join();
        assertThat(warmed.getState()).isEqualTo(RuntimeBindingRecord.State.READY);

        bindingRepository.requestStorageFence(TENANT, workspaceId, "delete-ws-op");
        broker.service()
                .retireStorageBinding(TENANT, workspaceId, "delete-ws-op",
                        warmed.getBindingId(), warmed.getGeneration())
                .toCompletableFuture().join();

        RuntimeBindingRecord retired = bindingRepository.findById(warmed.getBindingId());
        assertThat(stopCalls.get()).isEqualTo(1);
        assertThat(retired.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(retired.getDrainReceipt()).isNotNull();
        assertThat(retired.getDrainReceipt().matches(retired)).isTrue();

        assertBrokerFailure(
                broker.service().warmExternalWorkspace(TENANT, workspaceId, 1L, OWNER),
                409, "workspace_migrating");
    }

    @Test
    void defaultContractsAndArgumentValidationFailClosed() {
        RuntimeBrokerOperations bareBroker = mock(RuntimeBrokerOperations.class, org.mockito.Mockito.CALLS_REAL_METHODS);
        assertBrokerFailure(bareBroker.warmExternalWorkspace(TENANT, "ws", 1L, OWNER),
                501, "runtime_external_workspace_warm_unsupported");

        HarnessSessionResolver bareResolver = id -> CompletableFuture.failedFuture(new AssertionError());
        assertBrokerFailure(bareResolver.resolveExternalWorkspaceAdmission(TENANT, "ws", 1L, OWNER),
                409, "workspace_unavailable");

        WorkspaceExecutionStore bareStore = mock(WorkspaceExecutionStore.class, org.mockito.Mockito.CALLS_REAL_METHODS);
        assertThatThrownBy(() -> bareStore.authorizeExternalWorkspace(TENANT, "ws", 1L, OWNER))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                });

        assertThatThrownBy(() -> broker.service().warmExternalWorkspace("", "ws", 1L, OWNER))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> broker.service().warmExternalWorkspace(TENANT, "", 1L, OWNER))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> broker.service().warmExternalWorkspace(TENANT, "ws", 0L, OWNER))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> broker.service().warmExternalWorkspace(TENANT, "ws", 1L, ""))
                .isInstanceOf(IllegalArgumentException.class);
    }

    private void registerAndMaterialize(String workspaceId, String isolationClass, String owner) {
        var identity = new ExternalStorageIdentity(PROVIDER, TENANT + "-" + workspaceId, 1);
        var alias = new StorageAlias(workspaceId, "/aliases/" + workspaceId, MOUNT_ROOT, isolationClass);
        registrationService.ensureRegistered(TENANT, owner, "reg-" + workspaceId,
                new ExternalStorageRegistration(identity, alias), "Workspace " + workspaceId);
    }

    private String createExternalFilesSession(String workspaceId, String actorId,
            String cwdRelative, String idempotencyKey) {
        return createWorkspaceSession(
                agentStore, workspaceId, actorId, cwdRelative, idempotencyKey, WorkspaceToolProfiles.EXTERNAL_FILES);
    }

    private String createWorkspaceSession(ManagedAgentStore targetStore, String workspaceId, String actorId,
            String cwdRelative, String idempotencyKey, String toolProfile) {
        var tx = new TransactionTemplate(txManager);
        return tx.execute(status -> targetStore.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(TENANT)
                .actorId(actorId)
                .idempotencyKey(idempotencyKey)
                .requestDigest("digest-" + idempotencyKey)
                .agentId("qwen-code")
                .requestedToolProfile(toolProfile)
                .selection(new WorkspaceSelection(workspaceId, cwdRelative))
                .build())).sessionId();
    }

    private static ManagedAgentProperties externalWorkspaceProperties() {
        ManagedAgentProperties props = new ManagedAgentProperties();
        props.getHarness().setEnabled(true);
        props.getHarness().setWorkspaceFilesEnabled(true);
        props.getHarness().setApprovalMode("auto-edit");
        props.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        props.getSessionStore().setEnabled(true);
        props.getRuntimeBroker().setEnabled(true);
        props.getRuntimeBroker().setToken("broker-token");
        props.getRuntimeBroker().setProvisioner("external-workspace");
        props.getRuntimeBroker().setExternalProviderId(PROVIDER);
        props.getRuntimeBroker().setIsolationClass("session");
        props.getRuntimeBroker().setWorkspaceId("workspace-session");
        props.getRuntimeBroker().setWorkspaceCwd(MOUNT_ROOT);
        props.getRuntimeBroker().setBoundSessionIsolationClass("session");
        props.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        return props;
    }

    private static void wireExternalFilesAdmission(JdbcManagedWorkspaceRegistry registry,
            ManagedAgentProperties properties, ExternalStorageRegistrationStore registrations,
            RuntimeWarmer warmer) {
        wireExternalAdmission(registry, properties, registrations, warmer, false);
    }

    private static void wireExternalAdmission(JdbcManagedWorkspaceRegistry registry,
            ManagedAgentProperties properties, ExternalStorageRegistrationStore registrations,
            RuntimeWarmer warmer, boolean extensionsSupported) {
        HarnessConnector harness = mock(HarnessConnector.class);
        when(harness.supportsLifecycle(WorkspaceToolProfiles.EXTERNAL_FILES)).thenReturn(true);
        if (extensionsSupported) {
            when(harness.supportsLifecycle(WorkspaceToolProfiles.SHELL)).thenReturn(true);
            when(harness.supportsSessionExtensions()).thenReturn(true);
        }
        ObjectProvider<HarnessConnector> harnessProvider = providerOf(harness);
        ObjectProvider<RuntimeWarmer> warmerProvider = providerOf(warmer);
        ReflectionTestUtils.invokeMethod(registry, "configureExternalFiles",
                properties, registrations, harnessProvider, warmerProvider);
    }

    @SuppressWarnings("unchecked")
    private static <T> ObjectProvider<T> providerOf(T instance) {
        ObjectProvider<T> provider = mock(ObjectProvider.class);
        when(provider.getIfAvailable()).thenReturn(instance);
        return provider;
    }

    private WorkspacePhysicalTransport stubTransport() {
        HttpRuntimeTransport transport = mock(HttpRuntimeTransport.class);
        when(transport.withManagedExtensionCacheDirectory(any(), any())).thenReturn(transport);
        when(transport.attest(any(RuntimeLease.class), any(RuntimeProvisionRequest.class),
                any(RuntimeProvisionSeed.class)))
                .thenAnswer(invocation -> {
                    RuntimeLease lease = invocation.getArgument(0);
                    RuntimeProvisionRequest request = invocation.getArgument(1);
                    RuntimeProvisionSeed seed = invocation.getArgument(2);
                    return CompletableFuture.completedFuture(new RuntimeAttestation(
                            lease.getRuntimeInstanceId(), seed.getGatewayIncarnation(),
                            lease.getLeaseId(), lease.getEpoch(),
                            request.getScope(), seed.getProvisionRequestId(), request.getStorageId()));
                });
        when(transport.installContext(any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of()));
        when(transport.activateWorkspace(any(), any(), any(), anyBoolean()))
                .thenReturn(CompletableFuture.completedFuture(null));
        when(transport.acquire(any(), any()))
                .thenReturn(CompletableFuture.completedFuture(null));
        when(transport.release(any(), any()))
                .thenReturn(CompletableFuture.completedFuture(true));
        when(transport.stopExternalWorkspaceDrained(any(), any(), any(), anyLong()))
                .thenAnswer(invocation -> {
                    stopCalls.incrementAndGet();
                    return CompletableFuture.completedFuture(null);
                });
        return transport;
    }

    private static void assertBrokerFailure(CompletionStage<?> stage, int status, String code) {
        assertThatThrownBy(() -> stage.toCompletableFuture().join())
                .isInstanceOf(CompletionException.class)
                .cause()
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(status);
                    assertThat(error.getCode()).isEqualTo(code);
                });
    }

    private static final class RecordingExternalClient implements ExternalRuntimeClient {
        private final List<Map<String, Object>> provisions = new CopyOnWriteArrayList<>();
        private final AtomicReference<Map<String, Object>> lastStorage = new AtomicReference<>();
        private final AtomicBoolean provisioned = new AtomicBoolean();
        private volatile Runnable onProvision = () -> {};

        @Override
        public CompletionStage<Map<String, Object>> provision(Map<String, Object> request) {
            onProvision.run();
            provisions.add(request);
            @SuppressWarnings("unchecked")
            Map<String, Object> boot = (Map<String, Object>) request.get("boot");
            @SuppressWarnings("unchecked")
            Map<String, Object> storage = (Map<String, Object>) boot.get("storage");
            Map<String, Object> identity = new TreeMap<>();
            identity.put("physicalKey", storage.get("physicalKey"));
            identity.put("providerId", PROVIDER);
            identity.put("registrationRevision", storage.get("registrationRevision"));
            String storageRef = DigestUtils.sha256Hex(JsonCodec.encode(identity));
            lastStorage.set(Map.of("storageRef", storageRef, "mountRoot", storage.get("mountRoot"),
                    "continuity", "confirms"));
            provisioned.set(true);
            return CompletableFuture.completedFuture(Map.of(
                    "protocolVersion", 1,
                    "handle", request.get("handle")));
        }

        @Override
        public CompletionStage<Map<String, Object>> observe(Map<String, Object> request) {
            if (!provisioned.get()) {
                return CompletableFuture.completedFuture(Map.of(
                        "protocolVersion", 1,
                        "state", "STARTING",
                        "handle", request.get("handle")));
            }
            return CompletableFuture.completedFuture(Map.of(
                    "protocolVersion", 1,
                    "state", "RUNNING",
                    "handle", request.get("handle"),
                    "endpoint", "http://127.0.0.1:4096",
                    "storage", lastStorage.get()));
        }

        @Override
        public CompletionStage<Map<String, Object>> reattach(Map<String, Object> request) {
            return observe(request);
        }
    }
}
