package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.extensions.ManagedExtensionArchiveStore;
import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.ExternalStorageRegistrationController;
import com.alibaba.qwen.code.managedagent.api.PublicAgentController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.api.WorkspaceDiscoveryController;
import com.alibaba.qwen.code.managedagent.catalog.ManagedAgentDefinitionService;
import com.alibaba.qwen.code.managedagent.catalog.ManagedDefinitionPreparationService;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.definitions.ManagedAgentDefinitionPreparation.Command;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinition;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinitionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CreateSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.workspace.WorkspaceDiscoveryService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkerEnvironmentRouting;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.ByteArrayInputStream;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ExternalWorkspaceMaterializationTest {
    private static final String ROUTE = "/internal/managed-workspaces/v1/workspace:materialize-external";
    private final ObjectMapper json = new ObjectMapper();
    private ManagedSchemaJdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private ExternalStorageRegistrationStore registrations;
    private ExternalWorkspaceMaterializationStore store;
    private JdbcManagedWorkspaceRegistry registry;
    private ManagedAgentProperties properties;
    private ServerProperties server;
    private MockMvc mvc;

    DataSource source() {
        return new DriverManagerDataSource("jdbc:h2:mem:external-workspace-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    @BeforeEach
    void setUp() throws Exception {
        var source = source();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        registrations = new ExternalStorageRegistrationStore(jdbc, manager);
        store = new ExternalWorkspaceMaterializationStore(jdbc, manager);
        registry = new JdbcManagedWorkspaceRegistry(jdbc);
        properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken("operator-secret");
        server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        mvc = MockMvcBuilders.standaloneSetup(new ExternalStorageRegistrationController(
                registrations, store, properties, server)).setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(json)).build();
        register("tenant", "workspace");
    }

    @Test
    void materializesOnlyMetadataAndReplaysOriginalReceiptWithoutRestoringRevokedState() throws Exception {
        var storage = jdbc.queryForMap("SELECT * FROM ma_storage");
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        String first = mvc.perform(operator().content(body("workspace", "Name", "owner", "key", "first")))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(header().string("X-Request-Id", "first"))
                .andExpect(jsonPath("$.workspaceId").value("workspace"))
                .andExpect(jsonPath("$.ownerActorId").value("owner"))
                .andReturn().getResponse().getContentAsString();
        assertThat(jdbc.queryForMap("SELECT workspace_generation, state, workspace_kind FROM ma_workspace"))
                .containsEntry("workspace_generation", 1L).containsEntry("state", "ACTIVE")
                .containsEntry("workspace_kind", "ROOT");
        assertThat(jdbc.queryForObject("SELECT is_default FROM ma_workspace", Boolean.class)).isFalse();
        assertThat(jdbc.queryForObject("SELECT config_ref FROM ma_workspace", String.class))
                .isEqualTo(WorkspaceExecutionProfile.CONFIG_REF);
        assertThat(jdbc.queryForObject("SELECT policy_ref FROM ma_workspace", String.class))
                .isEqualTo(WorkspaceExecutionProfile.POLICY_REF);
        assertThat(registry.accessOf("tenant", "owner", "workspace").name()).isEqualTo("OWNER");
        assertThat(registry.canRead("tenant", "not-owner", "workspace")).isFalse();
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage")).isEqualTo(storage);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(owner.get("mount_state")).isEqualTo("UNVERIFIED");
        jdbc.update("DELETE FROM ma_workspace_access");
        jdbc.update("UPDATE ma_workspace SET display_name = 'Renamed', state = 'REMOVED'");
        ManagedSchema.initialize(jdbc.getDataSource());
        var replay = new ExternalWorkspaceMaterializationStore(jdbc, manager)
                .materialize("tenant", "workspace", "Name", "owner", "key", null);
        assertThat(json.writeValueAsString(replay)).isEqualTo(first);
        mvc.perform(operator().content(body("workspace", "Name", "owner", "key", "second")))
                .andExpect(status().isOk()).andExpect(header().string("X-Request-Id", "second"))
                .andExpect(jsonPath("$.state").value("ACTIVE"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
        assertThat(jdbc.queryForMap("SELECT display_name, state FROM ma_workspace"))
                .containsEntry("display_name", "Renamed").containsEntry("state", "REMOVED");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT result_json FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", String.class))
                .doesNotContain("operator-secret", "first", "second");
        assertNoExecution();
    }

    @Test
    void readsTheExistingWorkspaceByItsActualPhysicalKey() {
        store.materialize("tenant", "workspace", "Name", "owner-user", "key-a", null);
        register("tenant", "healthy");
        store.materialize("tenant", "healthy", "Healthy", "owner-user", "key-b", null);

        var stored = store.findByPhysicalKey("tenant", "provider", "tenant-workspace");

        assertThat(stored).isPresent().get().satisfies(receipt -> {
            assertThat(receipt.workspaceId()).isEqualTo("workspace");
            assertThat(receipt.ownerActorId()).isEqualTo("owner-user");
            assertThat(receipt.workspaceGeneration()).isEqualTo(1);
            assertThat(receipt.storageId()).isEqualTo("workspace");
        });
        assertThat(store.findByPhysicalKey("tenant", "provider", "tenant-healthy")).isPresent().get()
                .extracting(ExternalWorkspaceMaterializationStore.Receipt::workspaceId).isEqualTo("healthy");
        assertThat(store.findByPhysicalKey("tenant", "provider", "another-key")).isEmpty();
        assertThat(store.findByPhysicalKey("other-tenant", "provider", "tenant-workspace")).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(2);
    }

    @Test
    void resolvesThePhysicalWorkspaceWhenItsOwnerReferencesAnotherAlias() {
        store.materialize("tenant", "workspace", "Name", "owner-user", "key", null);
        jdbc.update("UPDATE ma_storage_owner SET storage_id = 'another-alias'");

        var stored = store.findByPhysicalKey("tenant", "provider", "tenant-workspace");

        assertThat(stored).isPresent().get().satisfies(receipt -> {
            assertThat(receipt.workspaceId()).isEqualTo("workspace");
            assertThat(receipt.storageId()).isEqualTo("workspace");
            assertThat(receipt.ownerActorId()).isEqualTo("owner-user");
        });
        assertThat(store.findByPhysicalKey("other-tenant", "provider", "tenant-workspace")).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isOne();
    }

    @Test
    void receiptInsertFailureRollsBackWorkspaceAndGrant() {
        var storage = jdbc.queryForMap("SELECT * FROM ma_storage");
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        jdbc.execute("ALTER TABLE ma_request_receipt ADD CONSTRAINT reject_test_materialization"
                + " CHECK(namespace <> 'EXTERNAL_WORKSPACE')");
        assertThatThrownBy(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", null))
                .isInstanceOfSatisfying(org.springframework.dao.DataAccessException.class, error -> {
                    assertThat(error.getMostSpecificCause()).isInstanceOf(java.sql.SQLException.class);
                    assertThat(error.getMostSpecificCause().getMessage()).containsIgnoringCase("reject_test_materialization");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isZero();
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage")).isEqualTo(storage);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_STORAGE'", Integer.class)).isEqualTo(1);
    }

    @Test
    void ownerCanDiscoverInertWorkspaceButNeitherEmptyNorPromptSessionCanStart() {
        store.materialize("tenant", "workspace", "Name", "owner", "key", null);
        var summary = registry.findReadable("tenant", "owner", "workspace");
        assertThat(summary.canCreateSession()).isFalse();
        assertThat(summary.canSelectDirectory()).isFalse();
        assertThat(registry.findReadable("tenant", "owner", List.of("workspace")).get("workspace").canCreateSession()).isFalse();
        var discovery = new WorkspaceDiscoveryController(new WorkspaceDiscoveryService(registry, json), mock(WorkspaceCreationStore.class), properties,
                mock(com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader.class));
        var tenant = new TenantContext("tenant", "owner");
        assertThat(discovery.publicList(tenant, null, null).getBody().data()).singleElement()
                .satisfies(item -> assertThat(item.canCreateSession()).isFalse());
        assertThat(discovery.webShellList(tenant, new WorkspaceDiscoveryController.QueryRequest(null, null)).getBody().data())
                .singleElement().satisfies(item -> {
                    assertThat(item.canCreateSession()).isFalse();
                    assertThat(item.canSelectDirectory()).isFalse();
                });
        assertThat(registry.readableDefault("tenant", "owner")).isNull();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var harness = mock(HarnessConnector.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        var coordinator = mock(HarnessCoordinator.class);
        var service = new ManagedAgentService(sessions, new RequestDigests(), coordinator, harness, registry,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        for (List<InputBlock> input : List.of(List.<InputBlock>of(), List.of(new InputBlock("input_text", "Read a file")))) {
            assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> service.createWorkspaceSession(
                    "tenant", "owner", "session-" + input.size(), "qwen-code", null, null, null,
                    input, new WorkspaceSelection("workspace", "."))))
                    .isInstanceOfSatisfying(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        }
        verifyNoInteractions(coordinator);
        assertThatThrownBy(() -> WorkspaceStorageKindGuard.requireLocalAlias(jdbc, "tenant", "workspace"))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, "tenant", "workspace"))
                .isInstanceOf(RuntimeBrokerException.class);
        assertNoExecution();
    }

    @Test
    void productionWiringNegotiatesBeforeRegisteredRootCreationAndPersistsExactProfile() {
        store.materialize("tenant", "workspace", "Name", "owner", "key", null);
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        var warmer = mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class);
        String profile = "hosted-workspace-external-files/1";
        when(warmer.supportsWorkspaceClose(profile)).thenReturn(true);
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class, () -> warmer);
            context.registerBean(com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.class, () -> registry);
            context.registerBean(com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.class, () -> new JdbcWorkspaceExecutionStore(jdbc, manager));
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles.class,
                    () -> mock(com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles.class));
            context.refresh();
            var execution = context.getBean(com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.class);
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            when(harness.supportsLifecycle(profile)).thenReturn(true);
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isTrue();
            assertThat(registry.listReadable("tenant", "owner", null, 10)).singleElement()
                    .satisfies(row -> {
                        assertThat(row.canCreateSession()).isTrue();
                        assertThat(row.canSelectDirectory()).isFalse();
                    });
            assertThat(registry.findReadable("tenant", "owner", List.of("workspace")).get("workspace").canCreateSession()).isTrue();
            properties.getRuntimeBroker().setExternalProviderId("other-provider");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            assertThat(registry.findReadable("tenant", "owner", List.of("workspace")).get("workspace").canCreateSession()).isFalse();
            assertThat(store.materialize("tenant", "workspace", "Name", "owner", "key", null).workspaceId()).isEqualTo("workspace");
            properties.getRuntimeBroker().setExternalProviderId("provider");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isTrue();
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            var transaction = new TransactionTemplate(manager);
            transaction.executeWithoutResult(status -> WorkspaceMigrationAdmission.requireOpen(jdbc, "tenant", "workspace"));
            jdbc.update("UPDATE ma_storage SET fence_operation_id='migration-fence'");
            assertThatThrownBy(() -> transaction.executeWithoutResult(status -> WorkspaceMigrationAdmission.requireOpen(jdbc, "tenant", "workspace")))
                    .isInstanceOf(RuntimeBrokerException.class);
            jdbc.update("UPDATE ma_storage SET fence_operation_id=NULL");
            jdbc.update("UPDATE ma_storage_owner SET maintenance_id='maintenance', maintenance_generation=1");
            assertThatThrownBy(() -> transaction.executeWithoutResult(status -> WorkspaceMigrationAdmission.requireOpen(jdbc, "tenant", "workspace")))
                    .isInstanceOf(RuntimeBrokerException.class);
            jdbc.update("UPDATE ma_storage_owner SET maintenance_id=NULL, maintenance_generation=NULL");
            for (var input : List.of(List.<java.util.Map<String, Object>>of(),
                    List.of(java.util.Map.<String, Object>of("type", "input_text", "text", "Read README")))) {
                var admitted = transaction.execute(status -> sessions.insertWorkspaceSessionCommand(
                        SessionCreationCommand.builder()
                                .tenantId("tenant")
                                .actorId("owner")
                                .idempotencyKey("create-" + input.size())
                                .requestDigest("digest-" + input.size())
                                .agentId("qwen-code")
                                .title("Files")
                                .input(input)
                                .payloadDigest(input.isEmpty() ? null : "input-digest")
                                .selection(new WorkspaceSelection("workspace", "."))
                                .build()));
                var saved = sessions.requireSession("tenant", admitted.sessionId());
                assertThat(saved.toolProfile()).isEqualTo(profile);
                var privateStore = new JdbcManagedSessionStore(jdbc);
                String writerToken = "external-approval-writer-token-0123456789";
                var writer = transaction.execute(status -> privateStore.acquireWriter("tenant", admitted.sessionId(), writerToken,
                        new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "writer", 60_000L)));
                var query = new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", writer.writerGeneration());
                var liveApproval = transaction.execute(status -> privateStore.approvalSelection("tenant", admitted.sessionId(), writerToken, query));
                assertThat(liveApproval).containsExactlyInAnyOrderEntriesOf(java.util.Map.of("mode", "yolo", "revision", 0L));
                assertThatThrownBy(() -> transaction.execute(status -> privateStore.approvalSelection("tenant", admitted.sessionId(), writerToken,
                        new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", writer.writerGeneration() + 1))))
                        .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
                assertThatThrownBy(() -> transaction.execute(status -> privateStore.approvalSelection("tenant", admitted.sessionId(), writerToken,
                        new ManagedSessionStoreModels.AuthorizeLifecycleRequest("foreign", "writer", writer.writerGeneration()))))
                        .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
                execution.authorize(saved);
                when(harness.supportsLifecycle(profile)).thenReturn(false);
                assertThatThrownBy(() -> execution.authorize(saved)).isInstanceOf(RuntimeBrokerException.class);
                when(harness.supportsLifecycle(profile)).thenReturn(true);
                if (!input.isEmpty()) {
                    var turn = sessions.findTurn("tenant", admitted.sessionId(), admitted.turnId()).orElseThrow();
                    assertThat(sessions.findTurnApprovalSelection("tenant", admitted.sessionId(), turn.promptId()))
                            .isEqualTo(new com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalSelection("yolo", 0));
                    assertThat(jdbc.queryForObject("SELECT approval_mode FROM ma_turn WHERE session_id=?", String.class, admitted.sessionId()))
                            .isEqualTo("yolo");
                    assertThat(jdbc.queryForObject("SELECT is_plan_enabled FROM ma_turn WHERE session_id=?", Boolean.class, admitted.sessionId())).isFalse();
                }
            }
            when(harness.supportsLifecycle(profile)).thenReturn(false);
            assertThatThrownBy(() -> transaction.execute(status -> sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant").actorId("owner")
                        .idempotencyKey("old-harness").requestDigest("digest")
                        .agentId("qwen-code").title("Files")
                        .input(List.of())
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build())))
                    .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
            when(harness.supportsLifecycle(profile)).thenReturn(true);
            when(warmer.supportsWorkspaceClose(profile)).thenReturn(false);
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            when(warmer.supportsWorkspaceClose(profile)).thenReturn(true);
            properties.getHarness().setWorkspaceFilesEnabled(false);
            assertThatThrownBy(() -> transaction.execute(status -> sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant").actorId("owner")
                        .idempotencyKey("disabled").requestDigest("digest")
                        .agentId("qwen-code").title("Files")
                        .input(List.of())
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build())))
                    .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
            properties.getHarness().setWorkspaceFilesEnabled(true);
            jdbc.update("UPDATE ma_workspace_access SET role='READER'");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            jdbc.update("UPDATE ma_workspace_access SET role='OWNER'");
            jdbc.update("UPDATE ma_storage SET registration_revision=2");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            assertThat(registry.listReadable("tenant", "owner", null, 10)).singleElement()
                    .satisfies(row -> assertThat(row.canCreateSession()).isFalse());
            assertThat(registry.findReadable("tenant", "owner", List.of("workspace")).get("workspace").canCreateSession()).isFalse();
            var binding = new ContextBinding(
                    "tenant", "workspace", 1, "workspace", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
            assertThatThrownBy(() -> registry.externalFilesAllowed(binding))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("external_storage_registration_mismatch"));
            assertThatThrownBy(() -> execution.requireExternalExecution(binding))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("external_storage_registration_mismatch"));
            jdbc.update("UPDATE ma_storage SET registration_revision=1");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isTrue();
            // version-1 external-files: the read must accept the widened shape, and still refuse
            // a version-1 child (parent set) — both directions of the widened predicate.
            {
                var admitted = transaction.execute(status -> sessions.insertWorkspaceSessionCommand(
                        SessionCreationCommand.builder()
                                .tenantId("tenant")
                                .actorId("owner")
                                .idempotencyKey("create-v1")
                                .requestDigest("digest-v1")
                                .agentId("qwen-code")
                                .title("Files")
                                .input(List.<java.util.Map<String, Object>>of())
                                .selection(new WorkspaceSelection("workspace", "."))
                                .build()));
                jdbc.update("UPDATE ma_session SET public_child_agents_version=1 WHERE tenant_id=? AND session_id=?",
                        "tenant", admitted.sessionId());
                var privateStore = new JdbcManagedSessionStore(jdbc);
                String writerToken = "external-approval-writer-token-0123456789";
                var writer = transaction.execute(status -> privateStore.acquireWriter("tenant", admitted.sessionId(), writerToken,
                        new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "writer", 60_000L)));
                var query = new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", writer.writerGeneration());
                var liveApproval = transaction.execute(status -> privateStore.approvalSelection("tenant", admitted.sessionId(), writerToken, query));
                assertThat(liveApproval).containsExactlyInAnyOrderEntriesOf(java.util.Map.of("mode", "yolo", "revision", 0L));
                jdbc.update("UPDATE ma_session SET parent_session_id=? WHERE tenant_id=? AND session_id=?",
                        admitted.sessionId(), "tenant", admitted.sessionId());
                var nullApproval = transaction.execute(status -> privateStore.approvalSelection("tenant", admitted.sessionId(), writerToken, query));
                assertThat(nullApproval).isNull();
            }
            jdbc.update("UPDATE ma_storage SET registration_state='RETIRED'");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
        }
    }

    @Test
    void exactOperatorBoundaryAndTenantAreRequiredWithoutActorAuthentication() throws Exception {
        String body = body("workspace", "Name", "owner", "key", null);
        mvc.perform(post(ROUTE).header("X-Qwen-Tenant-Id", "tenant").contentType("application/json").content(body))
                .andExpect(status().isForbidden());
        mvc.perform(operator().content(body).with(request -> {
            request.setRemoteAddr("192.0.2.1");
            return request;
        }).header("X-Forwarded-For", "127.0.0.1")).andExpect(status().isForbidden());
        mvc.perform(operator().content(body).with(request -> {
            request.setLocalAddr("192.0.2.1");
            return request;
        })).andExpect(status().isForbidden());
        properties.getInternalServer().setPort(9091);
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        properties.getInternalServer().setPort(0);
        server.setAddress(InetAddress.getByName("0.0.0.0"));
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        properties.getRuntimeBroker().setToken("different-secret");
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        properties.getRuntimeBroker().setToken("");
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        properties.getRuntimeBroker().setToken("operator-secret");
        mvc.perform(operator().content(body).with(request -> {
            request.removeHeader("X-Qwen-Tenant-Id");
            return request;
        })).andExpect(status().isBadRequest());
        mvc.perform(operator().content(body).with(request -> {
            request.removeHeader("X-Qwen-Tenant-Id");
            request.addHeader("X-Qwen-Tenant-Id", "bad/tenant");
            return request;
        })).andExpect(status().isBadRequest());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
        mvc.perform(operator().content(body)).andExpect(status().isOk());
        assertThat(registry.canRead("tenant", "owner", "workspace")).isTrue();
    }

    @Test
    void malformedExternalRegistrationIsANonRetryableWorkspaceAdmissionRefusal() {
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid");
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        when(harness.supportsLifecycle("hosted-workspace-external-files/1")).thenReturn(true);
        var warmer = mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class);
        when(warmer.supportsWorkspaceClose("hosted-workspace-external-files/1")).thenReturn(true);
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class, () -> warmer);
            context.registerBean(com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.class, () -> registry);
            context.refresh();
            store.materialize("tenant", "workspace", "Name", "owner", "key", null);
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isTrue();
            String registered = jdbc.queryForObject("SELECT registration_json FROM ma_storage", String.class);
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            for (String malformed : List.of("not-json", "{}",
                    registered.replace("\"registrationRevision\":1", "\"registrationRevision\":\"1\""))) {
                jdbc.update("UPDATE ma_storage SET registration_json = ?", malformed);
                assertThatThrownBy(() -> new TransactionTemplate(manager).executeWithoutResult(
                        status -> WorkspaceMigrationAdmission.requireOpen(jdbc, "tenant", "workspace")))
                        .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                            assertThat(error.getStatusCode()).isEqualTo(409);
                            assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                            assertThat(error.isRetryable()).isFalse();
                        });
                assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> sessions.insertWorkspaceSessionCommand(
                        SessionCreationCommand.builder()
                                .tenantId("tenant").actorId("owner")
                                .idempotencyKey("malformed-" + malformed.hashCode()).requestDigest("digest")
                                .agentId("qwen-code").title("Files")
                                .input(List.of())
                                .selection(new WorkspaceSelection("workspace", "."))
                                .build())))
                        .isInstanceOfSatisfying(
                                com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class, error -> {
                                    assertThat(error.getStatus()).isEqualTo(409);
                                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                                });
            }
        }
    }

    private void configureExternalFiles(AnnotationConfigApplicationContext context) {
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid");
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsLifecycle(WorkspaceToolProfiles.EXTERNAL_FILES)).thenReturn(true);
        var warmer = mock(RuntimeWarmer.class);
        when(warmer.supportsWorkspaceClose(WorkspaceToolProfiles.EXTERNAL_FILES)).thenReturn(true);
        context.registerBean(ManagedAgentProperties.class, () -> properties);
        context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
        context.registerBean(HarnessConnector.class, () -> harness);
        context.registerBean(RuntimeWarmer.class, () -> warmer);
        context.registerBean(ManagedWorkspaceRegistry.class, () -> registry);
        context.refresh();
        store.materialize("tenant", "workspace", "Name", "owner", "key", null);
    }

    @Test
    void sharedExternalFilesUseOnePlacementAndKeepEachSessionsDirectory() {
        try (var context = new AnnotationConfigApplicationContext()) {
            configureExternalFiles(context);
            var alias = new ExternalStorageRegistration.StorageAlias("shared", "/aliases/shared", "/worker/shared", "workspace");
            registrations.registerExternalStorage("tenant", "shared-storage", new ExternalStorageRegistration(
                    new ExternalStorageRegistration.ExternalStorageIdentity("provider", "shared-volume", 1), alias));
            store.materialize("tenant", "shared", "Shared", "owner", "shared-workspace", null);
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            var resolver = new WorkspaceRuntimeResolver(sessions, new JdbcWorkspaceExecutionStore(jdbc, manager),
                    properties, null, registrations);
            var bindings = new JdbcRuntimeBindingRepository(jdbc.getDataSource(), new AesGcmSecretProtector("test", new byte[32]));
            var placements = new java.util.ArrayList<RuntimeBindingRecord>();
            for (var directory : List.of("conversations/alpha", "conversations/bravo")) {
                var admission = new TransactionTemplate(manager).execute(status -> sessions.insertWorkspaceSessionCommand(
                        SessionCreationCommand.builder().tenantId("tenant").actorId("owner")
                                .idempotencyKey("create-" + placements.size()).requestDigest("digest-" + placements.size())
                                .agentId("qwen-code").input(List.of()).selection(new WorkspaceSelection("shared", directory)).build()));
                var saved = resolver.resolve(admission.sessionId());
                assertThat(saved.binding().getCwdRelative()).isEqualTo(directory);
                assertThat(saved.scope().getCanonicalCwd()).isEqualTo(alias.mountRoot());
                assertThat(saved.scope().getIsolationClass()).isEqualTo("workspace");
                placements.add(bindings.findOrCreate(new RuntimeProvisionRequest(saved.scope(), null, "external-workspace", "shared")));
            }
            var first = placements.getFirst();
            var second = placements.getLast();
            assertThat(second.getBindingId()).isEqualTo(first.getBindingId());
            assertThat(second.getGeneration()).isEqualTo(first.getGeneration());
            assertThat(second.getRequest().requestKey()).isEqualTo(first.getRequest().requestKey());
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding", Integer.class)).isOne();
            assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> registry.resolveForCreation(
                    "tenant", "owner", new WorkspaceSelection("workspace", "conversations/alpha"))))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
            properties.getRuntimeBroker().setEnabled(false);
            assertThat(registry.listReadable("tenant", "owner", null, 10))
                    .filteredOn(row -> "shared".equals(row.workspaceId())).singleElement()
                    .satisfies(row -> assertThat(row.canCreateSession()).isFalse());
            assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> registry.resolveForCreation(
                    "tenant", "owner", new WorkspaceSelection("shared", "conversations/alpha"))))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        }
    }

    @Test
    void externalFilesCreationRefusesMemoryStoreBinding() {
        try (var context = new AnnotationConfigApplicationContext()) {
            configureExternalFiles(context);
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> sessions.insertWorkspaceSessionCommand(
                    SessionCreationCommand.builder()
                            .tenantId("tenant").actorId("owner")
                            .idempotencyKey("memory-refused").requestDigest("digest")
                            .agentId("qwen-code").title("Files")
                            .input(List.of())
                            .selection(new WorkspaceSelection("workspace", "."))
                            .memoryStoreId("memory-1")
                            .build())))
                    .isInstanceOfSatisfying(
                            com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                            });
            var admitted = new TransactionTemplate(manager).execute(status -> sessions.insertWorkspaceSessionCommand(
                    SessionCreationCommand.builder()
                            .tenantId("tenant").actorId("owner")
                            .idempotencyKey("memory-control").requestDigest("digest")
                            .agentId("qwen-code").title("Files")
                            .input(List.of())
                            .selection(new WorkspaceSelection("workspace", "."))
                            .build()));
            assertThat(sessions.requireSession("tenant", admitted.sessionId()).toolProfile())
                    .isEqualTo("hosted-workspace-external-files/1");
        }
    }

    @Test
    void preparedDefinitionPinsAnExternalSessionToItsRevision() {
        properties.setDefinitionToolProfiles(List.of(WorkspaceToolProfiles.EXTERNAL_FILES, WorkspaceToolProfiles.FILES));
        properties.setDefinitionModels(List.of("prepared-model"));
        try (var context = new AnnotationConfigApplicationContext()) {
            configureExternalFiles(context);
            var digests = new RequestDigests();
            var revisions = new JdbcManagedAgentDefinitionStore(jdbc, digests);
            var definitions = new ManagedAgentDefinitionService(revisions, digests, json);
            var preparation = new ManagedDefinitionPreparationService(definitions,
                    new JdbcDefinitionPreparationStore(jdbc, json), registry, digests, json);
            var rules = new SdkHarnessRules();
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, rules,
                    null, new JdbcManagedSessionSkills(jdbc, json, digests, revisions), null, null, revisions, null, null);
            var service = new ManagedAgentService(sessions, digests, mock(HarnessCoordinator.class),
                    context.getBean(HarnessConnector.class), registry, rules);
            var request = definition(WorkspaceToolProfiles.EXTERNAL_FILES, "original instructions", null);
            var prepared = preparation.prepare(new Command("tenant", "owner", "workspace", "workspace",
                    "prepare", request, Instant.now().plusSeconds(60))).definition();
            String original = openSession(service, "owner", "first", prepared);
            var transaction = new TransactionTemplate(manager);
            var updated = transaction.execute(status -> definitions.update("tenant", prepared.id(), "v2",
                    definition(WorkspaceToolProfiles.EXTERNAL_FILES, "updated instructions",
                            Map.of("catalog_id", "review", "catalog_revision", 1, "definition_digest", "a".repeat(64))))).definition();
            assertThat(updated.revision()).isEqualTo("2");
            assertThat(updated.digest()).isNotEqualTo(prepared.digest());
            String pinnedAgain = openSession(service, "owner", "exact-old", prepared);
            for (String id : List.of(original, pinnedAgain)) {
                var view = service.getPublicSession("tenant", "owner", id);
                assertThat(view.agentId()).isEqualTo(prepared.id());
                assertThat(view.agentRevision()).isEqualTo(prepared.revision());
                assertThat(view.agentDefinitionDigest()).isEqualTo(prepared.digest());
            }
            String withHooks = openSession(service, "owner", "with-hooks", updated);
            assertThat(service.getPublicSession("tenant", "owner", withHooks).agentDefinitionDigest()).isEqualTo(updated.digest());

            var journal = new JdbcManagedSessionStore(jdbc);
            String writerToken = "pinned-external-writer-token-0123456789";
            var writer = transaction.execute(status -> journal.acquireWriter("tenant", original, writerToken,
                    new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "writer", 60_000L)));
            var approval = transaction.execute(status -> journal.approvalSelection("tenant", original, writerToken,
                    new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", writer.writerGeneration())));
            assertThat(approval).containsExactlyInAnyOrderEntriesOf(Map.of("mode", "default", "revision", 0L));
            var turn = transaction.execute(status -> service.submitTurn("tenant", "owner", "turn-1", original,
                    List.of(new InputBlock("input_text", "Review README"))));
            assertThat(turn.turnId()).isNotNull();
            var saved = sessions.requireSession("tenant", original);
            assertThat(revisions.pinnedContent(saved)).containsEntry("instructions", "original instructions")
                    .containsEntry("model", Map.of("id", "prepared-model"));
            var execution = new JdbcWorkspaceExecutionStore(jdbc, manager);
            execution.authorizePassiveAttachment(saved);
            execution.authorizeExternal(saved, null);

            var foreign = definitions.create("other-tenant", "foreign", request).definition();
            assertThatThrownBy(() -> openSession(service, "owner", "foreign-agent", foreign))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("agent_not_found"));
            assertThatThrownBy(() -> openSession(service, "non-member", "denied", prepared))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
            var local = definitions.create("tenant", "local", definition(WorkspaceToolProfiles.FILES, "local", null)).definition();
            assertThatThrownBy(() -> openSession(service, "owner", "local-profile", local))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        }
    }

    @Test
    void preparedShellDefinitionRunsOnSessionAndWorkspaceIsolatedExternalExtensionWorkers() {
        properties.setDefinitionToolProfiles(List.of(WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.FILES));
        properties.setDefinitionModels(List.of("prepared-model"));
        properties.getHarness().setEnabled(true);
        properties.getHarness().setApprovalMode("default");
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        properties.getExtensions().setEnabled(true);
        properties.getToolPublication().setEnabled(true);
        properties.getManagedExtensions().setEnabled(true);
        properties.getManagedExtensions().setMode("developer-process-group");
        properties.getManagedExtensions().setCacheDirectory("/worker/extension-cache");

        var harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsLifecycle(WorkspaceToolProfiles.SHELL)).thenReturn(true);
        when(harness.supportsSessionExtensions()).thenReturn(true);
        var warmer = mock(RuntimeWarmer.class);
        when(warmer.supportsWorkspaceClose(WorkspaceToolProfiles.SHELL)).thenReturn(true);
        try (var context = new AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(RuntimeWarmer.class, () -> warmer);
            context.registerBean(ManagedWorkspaceRegistry.class, () -> registry);
            context.registerBean(JdbcWorkspaceExecutionStore.class, () -> new JdbcWorkspaceExecutionStore(jdbc, manager));
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles.class,
                    () -> mock(com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles.class));
            context.refresh();

            store.materialize("tenant", "workspace", "Session Isolated", "owner", "key", null);
            var sharedAlias = new ExternalStorageRegistration.StorageAlias("shared", "/aliases/shared", "/worker/shared", "workspace");
            registrations.registerExternalStorage("tenant", "shared-storage", new ExternalStorageRegistration(
                    new ExternalStorageRegistration.ExternalStorageIdentity("provider", "shared-ext-volume", 1), sharedAlias));
            store.materialize("tenant", "shared", "Workspace Isolated", "owner", "shared-workspace", null);

            assertThat(registry.externalFilesAvailable()).isFalse();
            assertThat(registry.externalExtensionsAvailable()).isTrue();
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isTrue();
            assertThat(registry.findReadable("tenant", "owner", "shared").canCreateSession()).isTrue();
            assertThat(registry.findReadable("tenant", "owner", List.of("workspace", "shared")).get("shared").canCreateSession()).isTrue();
            assertThat(registry.externalShellAllowed(new ContextBinding("tenant", "shared", 1, "shared",
                    "conversations/alpha", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1))).isFalse();

            var digests = new RequestDigests();
            var revisions = new JdbcManagedAgentDefinitionStore(jdbc, digests);
            var definitions = new ManagedAgentDefinitionService(revisions, digests, json);
            var preparation = new ManagedDefinitionPreparationService(definitions,
                    new JdbcDefinitionPreparationStore(jdbc, json), registry, digests, json);
            var rules = new SdkHarnessRules();
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, rules,
                    null, new JdbcManagedSessionSkills(jdbc, json, digests, revisions), null, null, revisions, null, null);
            var service = new ManagedAgentService(sessions, digests, mock(HarnessCoordinator.class), harness, registry, rules);
            var prepared = preparation.prepare(new Command("tenant", "owner", "shared", "shared",
                    "prepare-shell", definition(WorkspaceToolProfiles.SHELL, "business shell instructions", null),
                    Instant.now().plusSeconds(60))).definition();

            var transaction = new TransactionTemplate(manager);
            var execution = context.getBean(JdbcWorkspaceExecutionStore.class);
            var resolver = new WorkspaceRuntimeResolver(sessions, execution, properties, null, registrations);
            var bindings = new JdbcRuntimeBindingRepository(jdbc.getDataSource(), new AesGcmSecretProtector("test", new byte[32]));

            String sessionIsolatedId = openSession(service, "owner", "ext-session", prepared);
            var sessionIsolated = sessions.requireSession("tenant", sessionIsolatedId);
            assertThat(sessionIsolated.agentId()).isEqualTo(prepared.id());
            assertThat(sessionIsolated.agentDefinitionDigest()).isEqualTo(prepared.digest());
            assertThat(sessionIsolated.toolProfile()).isEqualTo(WorkspaceToolProfiles.SHELL);
            assertThat(transaction.execute(status -> service.submitTurn("tenant", "owner", "turn-session",
                    sessionIsolatedId, List.of(new InputBlock("input_text", "Run skill")))).turnId()).isNotNull();
            execution.authorizePassiveAttachment(sessionIsolated);
            execution.authorizeExternal(sessionIsolated, null);
            var resolvedSession = resolver.resolve(sessionIsolatedId);
            assertThat(resolvedSession.scope().getIsolationClass()).isEqualTo("session");
            assertThat(resolvedSession.scope().getCapabilityDigest())
                    .isEqualTo(com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);

            var sharedBindings = new java.util.ArrayList<RuntimeBindingRecord>();
            for (String directory : List.of("conversations/alpha", "conversations/bravo")) {
                String id = transaction.execute(status -> service.createWorkspaceSession("tenant", "owner",
                        "ext-shared-" + sharedBindings.size(), prepared.id(), prepared.revision(), null, null,
                        List.of(), new WorkspaceSelection("shared", directory))).sessionId();
                var saved = sessions.requireSession("tenant", id);
                assertThat(saved.agentId()).isEqualTo(prepared.id());
                assertThat(saved.agentDefinitionDigest()).isEqualTo(prepared.digest());
                assertThat(saved.toolProfile()).isEqualTo(WorkspaceToolProfiles.SHELL);
                assertThat(transaction.execute(status -> service.submitTurn("tenant", "owner",
                        "turn-shared-" + sharedBindings.size(), id, List.of(new InputBlock("input_text", "Inspect")))).turnId()).isNotNull();
                execution.authorizePassiveAttachment(saved);
                execution.authorizeExternal(saved, null);
                var resolved = resolver.resolve(id);
                assertThat(resolved.binding().getCwdRelative()).isEqualTo(directory);
                assertThat(resolved.scope().getIsolationClass()).isEqualTo("workspace");
                assertThat(resolved.scope().getCanonicalCwd()).isEqualTo(sharedAlias.mountRoot());
                assertThat(resolved.scope().getCapabilityDigest())
                        .isEqualTo(com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
                sharedBindings.add(bindings.findOrCreate(new RuntimeProvisionRequest(resolved.scope(), null, "external-workspace", "shared")));
            }
            assertThat(sharedBindings.getLast().getBindingId()).isEqualTo(sharedBindings.getFirst().getBindingId());
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding", Integer.class)).isOne();

            var localFiles = definitions.create("tenant", "local-files",
                    definition(WorkspaceToolProfiles.FILES, "local files", null)).definition();
            assertThatThrownBy(() -> openSession(service, "owner", "refuse-local-files", localFiles))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
            assertThatThrownBy(() -> transaction.execute(status -> service.createWorkspaceSession("tenant", "owner",
                    "refuse-explicit-profile", prepared.id(), prepared.revision(), null, null, List.of(),
                    new WorkspaceSelection("shared", "."), null, null, List.of(), null, null, null, null, null,
                    WorkspaceToolProfiles.SHELL)))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("invalid_tool_profile"));

            properties.getManagedExtensions().setEnabled(false);
            assertThat(registry.findReadable("tenant", "owner", "shared").canCreateSession()).isFalse();
            assertThatThrownBy(() -> openSession(service, "owner", "refuse-disabled", prepared))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        }
    }

    private static AgentDefinitionRequest definition(String profile, String instructions, Map<String, Object> hooks) {
        return definition(profile, instructions, hooks, "default");
    }

    private static AgentDefinitionRequest definition(String profile, String instructions, Map<String, Object> hooks, String approval) {
        return new AgentDefinitionRequest(Map.of("id", "prepared-model"), instructions,
                List.of(Map.of("type", "hosted_profile", "profile", profile)), null, null, hooks,
                Map.of("approval_mode", approval), null, null);
    }

    private String openSession(ManagedAgentService service, String actor, String key, AgentDefinition definition) {
        return openSession(service, actor, key, definition, null, null);
    }

    private String openSession(ManagedAgentService service, String actor, String key, AgentDefinition definition,
            List<Pin> pins, String approval) {
        return new TransactionTemplate(manager).execute(status -> service.createWorkspaceSession(
                "tenant", actor, key, definition.id(), definition.revision(), null, null, List.of(),
                new WorkspaceSelection("workspace", "."), approval, null, List.of(), null, pins)).sessionId();
    }

    @Test
    void pinnedShellDefinitionKeepsItsRevisionApprovalAndExactPackageSelection(@TempDir Path archives) throws Exception {
        properties.setDefinitionToolProfiles(List.of(WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.EXTERNAL_FILES));
        properties.setDefinitionModels(List.of("prepared-model"));
        properties.getExtensions().setArtifactDirectory(archives.toString());
        properties.getExtensions().setAllowedActors(List.of("owner"));
        try (var context = new AnnotationConfigApplicationContext()) {
            context.registerBean(SecretProtector.class, () -> new AesGcmSecretProtector("test", new byte[32]));
            var packages = new ManagedExtensionPackageService(
                    new JdbcExtensionPackageRepository(jdbc, manager, json,
                            context.getDefaultListableBeanFactory().getBeanProvider(SecretProtector.class)),
                    registry, properties, new ManagedExtensionArchiveStore(properties), json);
            var harness = configureExternalExtensions(context, packages);
            var digests = new RequestDigests();
            var revisions = new JdbcManagedAgentDefinitionStore(jdbc, digests);
            var definitions = new ManagedAgentDefinitionService(revisions, digests, json);
            var skills = new JdbcManagedSessionSkills(jdbc, json, digests, revisions);
            var rules = new SdkHarnessRules();
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, rules,
                    null, skills, packages, null, revisions, null, null);
            context.registerBean(WorkerEnvironmentRouting.class, () -> mock(WorkerEnvironmentRouting.class));
            context.registerBean(ManagedAgentService.class, () -> new ManagedAgentService(
                    sessions, digests, mock(HarnessCoordinator.class), harness, registry, rules));
            context.refresh();
            var service = context.getBean(ManagedAgentService.class);
            var transaction = new TransactionTemplate(manager);
            var prepared = definitions.create("tenant", "shell-v1",
                    definition(WorkspaceToolProfiles.SHELL, "original instructions", null, "auto-edit")).definition();
            var updated = transaction.execute(status -> definitions.update("tenant", prepared.id(), "shell-v2",
                    definition(WorkspaceToolProfiles.SHELL, "updated instructions", null))).definition();
            assertThat(updated.revision()).isEqualTo("2");
            byte[] archive = "original context package".getBytes(StandardCharsets.UTF_8);
            var manifest = new ManagedExtensionPackages.Manifest(1, 1, "context", "1.0",
                    new ManagedExtensionPackages.Target("linux", "any"), List.of("context"));
            var published = packages.publish("tenant", "owner", "workspace", null, DigestUtils.sha256Hex(archive),
                    "package-v1", manifest, new ByteArrayInputStream(archive));
            byte[] updatedArchive = "updated context package".getBytes(StandardCharsets.UTF_8);
            packages.publish("tenant", "owner", "workspace", published.extensionId(), DigestUtils.sha256Hex(updatedArchive),
                    "package-v2", manifest, new ByteArrayInputStream(updatedArchive));
            var pins = List.of(new Pin(published.extensionId(), 1, published.packageDigest(), null));
            jdbc.update("UPDATE ma_workspace_access SET role='OPERATOR'");
            String id = openSession(service, "owner", "pinned-shell", prepared, pins, "auto-edit");
            assertThat(openSession(service, "owner", "pinned-shell", prepared, pins, "auto-edit")).isEqualTo(id);
            var saved = sessions.requireSession("tenant", id);
            assertThat(saved.agentId()).isEqualTo(prepared.id());
            assertThat(saved.agentRevision()).isEqualTo("1");
            assertThat(saved.agentDefinitionDigest()).isEqualTo(prepared.digest());
            assertThat(saved.toolProfile()).isEqualTo(WorkspaceToolProfiles.SHELL);
            assertThat(saved.approvalMode()).isEqualTo("auto-edit");
            assertThat(revisions.pinnedContent(saved)).containsEntry("instructions", "original instructions")
                    .containsEntry("model", Map.of("id", "prepared-model"));
            var selectedExtensions = json.valueToTree(skills.initialSelection("tenant", id).get("extensions"));
            assertThat(selectedExtensions).isEqualTo(json.readTree(json.writeValueAsString(pins)));
            var turn = transaction.execute(status -> service.submitTurn("tenant", "owner", "shell-turn", id,
                    List.of(new InputBlock("input_text", "Review README"))));
            assertThat(turn.turnId()).isNotNull();

            var shared = new ExternalStorageRegistration.StorageAlias("shared", "/aliases/shared", "/worker/shared", "workspace");
            registrations.registerExternalStorage("tenant", "shared-registration", new ExternalStorageRegistration(
                    new ExternalStorageRegistration.ExternalStorageIdentity("provider", "shared-volume", 1), shared));
            store.materialize("tenant", "shared", "Shared", "owner", "shared", null);
            var suite = packages.publish("tenant", "owner", "shared", null, DigestUtils.sha256Hex(archive), "suite",
                    new ManagedExtensionPackages.Manifest(1, 1, "sql-suite", "1.0", new ManagedExtensionPackages.Target("linux", "any"), List.of("agents")),
                    new ByteArrayInputStream(archive));
            var suitePins = List.of(new Pin(suite.extensionId(), 1, suite.packageDigest(), null));
            java.util.function.Function<String, String> openSuite = key -> transaction.execute(status -> service.createWorkspaceSession(
                    "tenant", "owner", key, prepared.id(), prepared.revision(), null, null, List.of(),
                    new WorkspaceSelection("shared", "."), null, null, List.of(), null, suitePins)).sessionId();
            when(harness.supportsPublicChildAgents()).thenReturn(true);
            properties.getHarness().setExternalWorkspacePackageChildAgentsEnabled(true);
            String legacy = openSuite.apply("before-agreement");
            assertThat(sessions.hasExternalPackageChildAdmission("tenant", legacy)).isFalse();
            when(harness.supportsExternalPackageChildAgents()).thenReturn(true);
            assertThat(openSuite.apply("before-agreement")).isEqualTo(legacy);
            assertThat(sessions.requireSession("tenant", legacy).publicChildAgentsVersion()).isZero();
            String capable = openSuite.apply("after-agreement");
            assertThat(sessions.hasExternalPackageChildAdmission("tenant", capable)).isTrue();
            assertThat(sessions.requireSession("tenant", capable).publicChildAgentsVersion()).isOne();
            assertThat(sessions.hasExternalPackageChildAdmission("tenant", id)).isFalse();

            assertThatThrownBy(() -> openSession(service, "owner", "approval-override", prepared, pins, "default"))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("unsupported_approval_mode"));
            var wrongPin = List.of(new Pin(published.extensionId(), 1, DigestUtils.sha256Hex(updatedArchive), null));
            assertThatThrownBy(() -> openSession(service, "owner", "wrong-pin", prepared, wrongPin, null))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("extension_package_not_found"));
            var files = definitions.create("tenant", "files",
                    definition(WorkspaceToolProfiles.EXTERNAL_FILES, "files only", null)).definition();
            assertThatThrownBy(() -> openSession(service, "owner", "files-with-pins", files, pins, null))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
            properties.getManagedExtensions().setEnabled(false);
            properties.getHarness().setWorkspaceShellEnabled(false);
            assertThat(registry.externalFilesAvailable()).isTrue();
            assertThat(registry.externalExtensionsAvailable()).isFalse();
            assertThatThrownBy(() -> openSession(service, "owner", "files-only-deployment", prepared))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        }
    }

    @Test
    void pinnedShellCreationRejectsTopLevelProfilesAndMissingDefinitionIdentity() {
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var binding = new ContextBinding("tenant", "workspace", 1, "workspace", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        when(workspaces.externalExtensionsAllowed(binding)).thenReturn(true);
        var pin = new AgentSessionPolicies.AgentPin("1", "a".repeat(64), "auto-edit", WorkspaceToolProfiles.SHELL,
                false, false, List.of());
        for (String requested : List.of(WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.EXTERNAL_FILES)) {
            var command = SessionCreationCommand.builder().agentId("custom-agent")
                    .requestedToolProfile(requested).input(List.of()).build();
            assertThatThrownBy(() -> ExternalWorkspaceSessionPolicies.creationPin(true, workspaces, binding, pin, command))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        }
        var unpinned = new AgentSessionPolicies.AgentPin("1", null, "auto-edit", WorkspaceToolProfiles.SHELL,
                false, false, List.of());
        var command = SessionCreationCommand.builder().agentId("custom-agent").input(List.of()).build();
        assertThatThrownBy(() -> ExternalWorkspaceSessionPolicies.creationPin(true, workspaces, binding, unpinned, command))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
    }

    @Test
    void malformedExternalRegistrationIsANonRetryableApprovalChangeRefusal() {
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid");
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        when(harness.supportsLifecycle("hosted-workspace-external-files/1")).thenReturn(true);
        var warmer = mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class);
        when(warmer.supportsWorkspaceClose("hosted-workspace-external-files/1")).thenReturn(true);
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class, () -> warmer);
            context.registerBean(com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.class, () -> registry);
            context.refresh();
            store.materialize("tenant", "workspace", "Name", "owner", "key", null);
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            var admitted = new TransactionTemplate(manager).execute(status -> sessions.insertWorkspaceSessionCommand(
                    SessionCreationCommand.builder()
                            .tenantId("tenant").actorId("owner")
                            .idempotencyKey("approval-lane").requestDigest("digest")
                            .agentId("qwen-code").title("Files")
                            .input(List.of())
                            .selection(new WorkspaceSelection("workspace", "."))
                            .build()));
            jdbc.update("UPDATE ma_storage SET registration_json = 'not-json'");
            assertThatThrownBy(() -> new TransactionTemplate(manager).executeWithoutResult(status ->
                    sessions.changeSessionApproval("tenant", "owner", admitted.sessionId(),
                            "approval", "digest", "default", 0, true, true)))
                    .isInstanceOfSatisfying(
                            com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("unsupported_feature");
                            });
        }
    }

    @Test
    void explicitExternalFilesCreationKeepsItsProfileWhenDefaultExtensionPinsAreAvailable() {
        var packages = mock(ExtensionPackages.class);
        try (var context = new AnnotationConfigApplicationContext()) {
            var harness = configureExternalExtensions(context, packages);
            when(packages.hasSkillCatalog()).thenReturn(true);
            when(packages.defaultImportsSupported("tenant", "owner", "workspace")).thenReturn(true);
            when(packages.defaultSkillPins("tenant", "owner", "workspace", "create-files"))
                    .thenReturn(List.of(new Pin("available", 1, "a".repeat(64), null)));
            var rules = new SdkHarnessRules();
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, rules);
            context.registerBean(WorkerEnvironmentRouting.class, () -> mock(WorkerEnvironmentRouting.class));
            context.registerBean(ManagedAgentService.class, () -> new ManagedAgentService(
                    sessions, new RequestDigests(), mock(HarnessCoordinator.class), harness, registry, rules));
            context.refresh();
            assertThat(registry.externalExtensionsAvailable()).isTrue();
            var transaction = new TransactionTemplate(manager);
            String defaultProfile = transaction.execute(status ->
                    sessions.creationToolProfile("tenant", "owner", "qwen-code", null, "workspace"));
            assertThat(defaultProfile).isEqualTo(WorkspaceToolProfiles.SHELL);
            var service = context.getBean(ManagedAgentService.class);
            var created = transaction.execute(status -> service.createWorkspaceSession(
                    "tenant", "owner", "create-files", "qwen-code", null, "Files", null,
                    List.of(), new WorkspaceSelection("workspace", "."), null, null, List.of(),
                    null, null, null, null, null, WorkspaceToolProfiles.EXTERNAL_FILES));

            assertThat(sessions.requireSession("tenant", created.sessionId()).toolProfile())
                    .isEqualTo(WorkspaceToolProfiles.EXTERNAL_FILES);
            verify(packages, never()).defaultSkillPins("tenant", "owner", "workspace", "create-files");
        }
    }

    private HarnessConnector configureExternalExtensions(AnnotationConfigApplicationContext context, ExtensionPackages packages) {
        store.materialize("tenant", "workspace", "Name", "owner", "materialize", null);
        configureExternalExtensionExecution();
        var harness = mock(HarnessConnector.class);
        var warmer = mock(RuntimeWarmer.class);
        for (String profile : List.of(WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.EXTERNAL_FILES)) {
            when(harness.supportsLifecycle(profile)).thenReturn(true);
            when(warmer.supportsWorkspaceClose(profile)).thenReturn(true);
        }
        when(harness.isAvailable()).thenReturn(true);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsSessionExtensions()).thenReturn(true);
        context.registerBean(ManagedAgentProperties.class, () -> properties);
        context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
        context.registerBean(HarnessConnector.class, () -> harness);
        context.registerBean(RuntimeWarmer.class, () -> warmer);
        context.registerBean(ManagedWorkspaceRegistry.class, () -> registry);
        context.registerBean(ManagedArtifactReader.class, () -> mock(ManagedArtifactReader.class));
        context.registerBean(ExtensionPackages.class, () -> packages);
        return harness;
    }

    @Test
    void fullShellAloneAdmitsEphemeralWorkspaceThroughDefaultSkillDiscovery() throws Exception {
        configureExternalExtensionExecution();
        registerEphemeralWorkspace();
        var harness = mock(HarnessConnector.class);
        var warmer = mock(RuntimeWarmer.class);
        when(harness.isAvailable()).thenReturn(true);
        when(harness.supportsLifecycle(WorkspaceToolProfiles.SHELL)).thenReturn(true);
        when(harness.supportsSessionExtensions()).thenReturn(true);
        when(warmer.supportsWorkspaceClose(WorkspaceToolProfiles.SHELL)).thenReturn(true);
        var packages = mock(ExtensionPackages.class);
        when(packages.hasSkillCatalog()).thenReturn(true);
        when(packages.defaultImportsSupported("tenant", "owner", "ephemeral-workspace")).thenReturn(true);
        var rules = new SdkHarnessRules();
        var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, rules);
        try (var context = externalSessionContext(harness, warmer, packages, sessions, rules)) {
            assertEphemeralDiscovery(true);
            var api = new PublicAgentController(context.getBean(ManagedAgentService.class), null, null, null, null, null);
            var request = json.readValue("""
                    {"agent_id":"qwen-code","workspace":{"workspace_id":"ephemeral-workspace"},"tool_profile":"hosted-workspace-shell/1"}
                    """, CreateSessionRequest.class);
            var response = new TransactionTemplate(manager).execute(status ->
                    api.create(new TenantContext("tenant", "owner"), "shell", request));
            assertThat(response.getStatusCode().value()).isEqualTo(202);
            assertThat(sessions.requireSession("tenant", response.getBody().id()).toolProfile()).isEqualTo(WorkspaceToolProfiles.SHELL);
            assertThat(context.getBean(ManagedAgentService.class)
                    .getWebShellSessionMetadata("tenant", "owner", response.getBody().id())
                    .workspace().filesSupported()).isFalse();
            String storageId = jdbc.queryForObject(
                    "SELECT storage_id FROM ma_workspace WHERE tenant_id = 'tenant' AND workspace_id = 'ephemeral-workspace'",
                    String.class);
            jdbc.update("UPDATE ma_storage SET storage_kind = 'CSI' WHERE tenant_id = 'tenant' AND storage_id = ?",
                    storageId);
            assertThat(context.getBean(ManagedAgentService.class)
                    .getWebShellSessionMetadata("tenant", "owner", response.getBody().id())
                    .workspace().filesSupported()).isFalse();
            verify(packages).defaultSkillPins("tenant", "owner", "ephemeral-workspace", "shell");
        }
    }

    private void configureExternalExtensionExecution() {
        properties.getHarness().setEnabled(true);
        properties.getHarness().setApprovalMode("default");
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        properties.getExtensions().setEnabled(true);
        properties.getToolPublication().setEnabled(true);
        properties.getManagedExtensions().setEnabled(true);
        properties.getManagedExtensions().setMode("developer-process-group");
        properties.getManagedExtensions().setCacheDirectory("/worker/extension-cache");
    }

    private AnnotationConfigApplicationContext externalSessionContext(HarnessConnector harness, RuntimeWarmer warmer,
            ExtensionPackages packages, ManagedAgentStore sessions, SdkHarnessRules rules) {
        var context = new AnnotationConfigApplicationContext();
        context.registerBean(ManagedAgentProperties.class, () -> properties);
        context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
        context.registerBean(HarnessConnector.class, () -> harness);
        context.registerBean(RuntimeWarmer.class, () -> warmer);
        context.registerBean(ManagedWorkspaceRegistry.class, () -> registry);
        context.registerBean(ManagedArtifactReader.class, () -> mock(ManagedArtifactReader.class));
        context.registerBean(ExtensionPackages.class, () -> packages);
        context.registerBean(WorkerEnvironmentRouting.class, () -> mock(WorkerEnvironmentRouting.class));
        context.registerBean(ManagedAgentService.class, () -> new ManagedAgentService(
                sessions, new RequestDigests(), mock(HarnessCoordinator.class), harness, registry, rules));
        context.refresh();
        return context;
    }

    @Test
    void unreadableExternalExtensionRegistrationRefusesTurnAndApprovalAdmission() {
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var queries = mock(AgentSessionQueries.class);
        var session = mock(SessionRecord.class);
        var binding = new ContextBinding("tenant", "workspace", 1, "workspace", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        when(session.toolProfile()).thenReturn(WorkspaceToolProfiles.SHELL);
        when(session.agentId()).thenReturn("qwen-code");
        when(session.workspace()).thenReturn(binding);
        when(workspaces.isExternal(binding)).thenReturn(true);
        when(workspaces.externalExtensionsAllowed(binding)).thenThrow(
                new RuntimeBrokerException(503, "runtime_external_unavailable", "Unreadable registration", true));

        assertThat(ExternalWorkspaceSessionPolicies.admitsExtensionTurn(workspaces, queries, "owner", session))
                .isFalse();
        assertThat(ExternalWorkspaceSessionPolicies.refusesApprovalSelection(session, workspaces, queries))
                .isTrue();
        verifyNoInteractions(queries);
    }

    @Test
    void malformedExternalRegistrationOnlyDisablesItsWorkspaceInBatchDiscovery() {
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid");
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        when(harness.supportsLifecycle("hosted-workspace-external-files/1")).thenReturn(true);
        var warmer = mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class);
        when(warmer.supportsWorkspaceClose("hosted-workspace-external-files/1")).thenReturn(true);
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class, () -> warmer);
            context.registerBean(com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.class, () -> registry);
            context.refresh();
            store.materialize("tenant", "workspace", "Name", "owner", "key", null);
            register("tenant", "healthy");
            store.materialize("tenant", "healthy", "Healthy", "owner", "healthy-key", null);
            jdbc.update("UPDATE ma_storage SET registration_json = 'not-json' WHERE storage_id = ?",
                    "workspace");

            assertThat(registry.listReadable("tenant", "owner", null, 10))
                    .hasSize(2)
                    .anySatisfy(row -> {
                        assertThat(row.workspaceId()).isEqualTo("workspace");
                        assertThat(row.canCreateSession()).isFalse();
                    })
                    .anySatisfy(row -> {
                        assertThat(row.workspaceId()).isEqualTo("healthy");
                        assertThat(row.canCreateSession()).isTrue();
                    });
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            assertThat(registry.findReadable("tenant", "owner", List.of("workspace", "healthy")))
                    .containsEntry("workspace", new com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ReadableGrant(
                            "workspace", 1, "workspace", false))
                    .containsEntry("healthy", new com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ReadableGrant(
                            "healthy", 1, "healthy", true));
        }
    }

    @Test
    void malformedRegistrationStaysListedWhileBindRefusesAndNullRegistrationStaysHidden() {
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            configureExternalFiles(context);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                            + " VALUES ('tenant', 'workspace', ?, 'OWNER')",
                    "granted".getBytes(java.nio.charset.StandardCharsets.UTF_8));
            jdbc.update("UPDATE ma_storage SET registration_json = 'not-json' WHERE storage_id = 'workspace'");

            assertThat(ExternalPrivateWorkspaceGuard.admitsStorage(jdbc, "tenant", "granted", "workspace")).isTrue();
            assertThat(registry.listReadable("tenant", "granted", null, 10))
                    .filteredOn(row -> "workspace".equals(row.workspaceId()))
                    .singleElement().satisfies(row -> assertThat(row.canCreateSession()).isFalse());
            assertThatThrownBy(() -> new TransactionTemplate(manager).executeWithoutResult(status ->
                    registry.resolveForCreation("tenant", "granted", new WorkspaceSelection("workspace", "."))))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    });

            jdbc.update("UPDATE ma_storage SET registration_state = 'FENCE_ONLY', registration_json = NULL"
                    + " WHERE storage_id = 'workspace'");
            assertThat(ExternalPrivateWorkspaceGuard.admitsStorage(jdbc, "tenant", "granted", "workspace")).isFalse();
            assertThat(registry.listReadable("tenant", "granted", null, 10))
                    .noneMatch(row -> "workspace".equals(row.workspaceId()));
        }
    }

    @Test
    void recoveryEligibilityPropagatesRetryable503ForCorruptRegistration() {
        store.materialize("tenant", "workspace", "Name", "alice", "recovery-key", null);
        jdbc.update("UPDATE ma_storage SET registration_json = 'not-json' WHERE storage_id = 'workspace'");
        var recovery = new JdbcExternalOwnerRecoveryRepository(jdbc, registrations, manager);

        assertThatThrownBy(() -> recovery.isOwnerSelfRecoveryEligible("tenant", "alice", "workspace"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("runtime_external_unavailable");
                    assertThat(error.isRetryable()).isTrue();
                });
    }

    @Test
    void ephemeralWorkspaceAdmitsFilesAndRefusesForegroundShell() {
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setExternalWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        properties.getToolPublication().setEnabled(true);
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid");
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        when(harness.supportsLifecycle("hosted-workspace-external-files/1")).thenReturn(true);
        when(harness.supportsLifecycle("hosted-workspace-external-shell/1")).thenReturn(true);
        var warmer = mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class);
        when(warmer.supportsWorkspaceClose("hosted-workspace-external-files/1")).thenReturn(true);
        when(warmer.supportsWorkspaceClose("hosted-workspace-external-shell/1")).thenReturn(true);
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class, () -> warmer);
            context.registerBean(ManagedWorkspaceRegistry.class, () -> registry);
            context.refresh();
            registerEphemeralWorkspace();
            assertEphemeralDiscovery(true);
            var ephemeral = new ContextBinding("tenant", "ephemeral-workspace", 1, "ephemeral-workspace",
                    ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
            assertThat(registry.externalFilesAllowed(ephemeral)).isTrue();
            assertThat(registry.externalShellAllowed(ephemeral)).isFalse();
            store.materialize("tenant", "workspace", "Name", "owner", "key", null);
            var durable = new ContextBinding("tenant", "workspace", 1, "workspace",
                    ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
            assertThat(registry.externalShellAllowed(durable)).isTrue();

            when(harness.supportsLifecycle(WorkspaceToolProfiles.EXTERNAL_FILES)).thenReturn(false);
            assertEphemeralDiscovery(false);
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isTrue();
            when(harness.supportsLifecycle(WorkspaceToolProfiles.EXTERNAL_FILES)).thenReturn(true);

            jdbc.update("UPDATE ma_storage SET registration_json = 'not-json' WHERE storage_id = ?",
                    "ephemeral-workspace".getBytes(java.nio.charset.StandardCharsets.UTF_8));
            assertThat(registry.findReadable("tenant", "owner", "ephemeral-workspace").canCreateSession())
                    .isFalse();
            assertThat(registry.findReadable("tenant", "owner", List.of("ephemeral-workspace"))
                    .get("ephemeral-workspace").canCreateSession()).isFalse();
        }
    }

    private void registerEphemeralWorkspace() {
        new ExternalWorkspaceRegistrationService(registrations, store).ensureEphemeralRegistered(
                "tenant", "owner", "ephemeral", new EphemeralWorkspaceRegistration(
                        properties.getRuntimeBroker().getExternalProviderId(), "ephemeral-workspace", "/worker/ephemeral", 1), "Ephemeral");
    }

    private void assertEphemeralDiscovery(boolean expected) {
        String id = "ephemeral-workspace";
        assertThat(registry.findReadable("tenant", "owner", id).canCreateSession()).isEqualTo(expected);
        assertThat(registry.findReadable("tenant", "owner", List.of(id)).get(id).canCreateSession()).isEqualTo(expected);
        assertThat(registry.listReadable("tenant", "owner", null, 10)).filteredOn(row -> id.equals(row.workspaceId()))
                .singleElement().satisfies(row -> assertThat(row.canCreateSession()).isEqualTo(expected));
    }

    @Test
    void closedBoundedRequestRejectsUnknownDuplicateTrailingAndInvalidOwner() throws Exception {
        String valid = body("workspace", "Name", "owner", "key", null);
        for (String invalid : List.of(valid.replace("\"owner\"", "\"\""),
                valid.replace("\"owner\"", "null"), valid.replace("\"owner\"", "\"a\\nb\""),
                valid.replace("\"owner\"", "\"" + "a".repeat(513) + "\""),
                valid.replace("\"ownerActorId\":", "\"ownerActorId\":\"other\",\"ownerActorId\":"),
                valid.replace("\"registeredAliasId\":", "\"identity\":{},\"registeredAliasId\":"), valid + "{}")) {
            mvc.perform(operator().content(invalid)).andExpect(status().isBadRequest())
                    .andExpect(header().string("Cache-Control", "no-store"));
        }
        mvc.perform(operator().content(" ".repeat(1280 * 1024 + 1))).andExpect(status().isPayloadTooLarge());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
    }

    @Test
    void receiptIdentityIsTenantScopedAndChangedContentConflicts() {
        store.materialize("tenant", "workspace", "Name", "owner", "key", null);
        for (var changed : List.of(List.of("workspace", "Other", "owner"), List.of("workspace", "Name", "other"),
                List.of("other", "Name", "owner"))) {
            conflict(() -> store.materialize("tenant", changed.get(0), changed.get(1), changed.get(2), "key", null), "idempotency_conflict");
        }
        conflict(() -> store.materialize("other-tenant", "workspace", "Name", "owner", "key", null), "external_workspace_conflict");
        register("other-tenant", "workspace");
        store.materialize("other-tenant", "workspace", "Other", "other-owner", "key", null);
        assertThat(registry.canRead("other-tenant", "owner", "workspace")).isFalse();
        assertThat(registry.canRead("other-tenant", "other-owner", "workspace")).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isEqualTo(2);
    }

    @Test
    void rejectsPersistedTupleDriftAndBusyOwnersWithoutPartialMaterialization() {
        String physical = jdbc.queryForObject("SELECT physical_id FROM ma_storage", String.class);
        for (String mutation : List.of("storage_kind = 'LOCAL'", "registration_state = 'RETIRING'",
                "registration_revision = 2", "physical_id = 'wrong'")) {
            jdbc.update("UPDATE ma_storage SET " + mutation);
            conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", null), "external_workspace_conflict");
            jdbc.update("UPDATE ma_storage SET storage_kind = 'EXTERNAL', registration_state = 'REGISTERED',"
                    + " registration_revision = 1, physical_id = ?", physical);
        }
        String registration = jdbc.queryForObject("SELECT registration_json FROM ma_storage", String.class);
        jdbc.update("UPDATE ma_storage SET registration_json = ?", registration.replace("\"tenantWorkspaceId\":\"workspace\"",
                "\"tenantWorkspaceId\":\"other\""));
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", null), "external_workspace_conflict");
        // R23-1: a field-type drift the strict shared decoder refuses must not
        // be scalar-coerced into a committed ACTIVE Workspace here.
        for (String drifted : List.of("\"registrationRevision\":\"1\"", "\"registrationRevision\":1.0")) {
            jdbc.update("UPDATE ma_storage SET registration_json = ?",
                    registration.replace("\"registrationRevision\":1", drifted));
            conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", null), "external_workspace_conflict");
        }
        jdbc.update("UPDATE ma_storage SET registration_json = ?", registration);
        // An unreadable stored registration is a permanent ownership refusal
        // (409), not a malformed-request 400 from the decode exception.
        for (String malformed : List.of("not-json", "{\"kind\":\"ephemeral\"}")) {
            jdbc.update("UPDATE ma_storage SET registration_json = ?", malformed);
            conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", null), "external_workspace_conflict");
        }
        jdbc.update("UPDATE ma_storage SET registration_json = ?", registration);
        new TransactionTemplate(manager).executeWithoutResult(status ->
                conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", null), "workspace_unavailable"));
        for (String mutation : List.of("mount_root = '/other'", "mount_revision = 2", "holder_id = 'held'", "maintenance_id = 'maintenance'")) {
            jdbc.update("UPDATE ma_storage_owner SET " + mutation);
            conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", null), "external_workspace_conflict");
            jdbc.update("UPDATE ma_storage_owner SET mount_root = '/worker/workspace', mount_revision = 1, holder_id = NULL, maintenance_id = NULL");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isZero();
    }

    @Test
    void refusesExistingWorkspaceAndRuntimeWithoutAdoptingThem() {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES ('tenant', 'existing', 2, 'workspace',"
                + " 'Existing', ?, ?, 'REMOVED')", WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", null), "external_workspace_conflict");
        register("tenant", "second");
        jdbc.update("INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id, workspace_id,"
                + " workspace_generation, canonical_cwd, capability_digest, isolation_class, provisioner_kind,"
                + " storage_id, runtime_generation, binding_state, attestation_generation, is_drain_requested,"
                + " operation_generation, record_version, last_active_at)"
                + " VALUES ('binding', ?, ?, 'tenant', 'second', '1', '/workspace', 'digest', 'session',"
                + " 'external', 'second', 1, 'READY', 1, FALSE, 0, 1, 0)", "a".repeat(64), "b".repeat(64));
        conflict(() -> store.materialize("tenant", "second", "Name", "owner", "other-key", null), "external_workspace_conflict");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isZero();
    }

    @Test
    void concurrentSameKeyReplaysAndDifferentKeysHaveOnlyOneWinner() throws Exception {
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var attempts = List.of(1, 2).stream().map(index -> pool.submit(() -> {
                start.await(5, TimeUnit.SECONDS);
                return store.materialize("tenant", "workspace", "Name", "owner", "key", null);
            })).toList();
            start.countDown();
            assertThat(attempts.get(0).get(15, TimeUnit.SECONDS)).isEqualTo(attempts.get(1).get(15, TimeUnit.SECONDS));
        }
        register("tenant", "second");
        var secondStart = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var attempts = List.of("one", "two").stream().map(key -> pool.submit(() -> {
                secondStart.await(5, TimeUnit.SECONDS);
                try {
                    store.materialize("tenant", "second", "Name", "owner", key, null);
                    return "created";
                } catch (RuntimeBrokerException error) {
                    return error.getCode();
                }
            })).toList();
            secondStart.countDown();
            assertThat(List.of(attempts.get(0).get(15, TimeUnit.SECONDS), attempts.get(1).get(15, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder("created", "external_workspace_conflict");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isEqualTo(2);
    }

    @Test
    void materializesTheOperatorsInstructionFilesAsTheImportedRecord() throws Exception {
        mvc.perform(operator().content("{\"registeredAliasId\":\"workspace\",\"displayName\":\"Name\","
                + "\"ownerActorId\":\"owner\",\"idempotencyKey\":\"bad-path\",\"instructionFiles\":["
                + "{\"name\":\"node_modules/pkg/QWEN.md\",\"text\":\"bad\"}]}"))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.error.code").value("invalid_request"));
        mvc.perform(operator().content("{\"registeredAliasId\":\"workspace\",\"displayName\":\"Name\","
                + "\"ownerActorId\":\"owner\",\"idempotencyKey\":\"dup\",\"instructionFiles\":["
                + "{\"name\":\"QWEN.md\",\"text\":\"a\"},{\"name\":\"QWEN.md\",\"text\":\"b\"}]}"))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.error.code").value("invalid_request"));
        mvc.perform(operator().content("{\"registeredAliasId\":\"workspace\",\"displayName\":\"Name\","
                + "\"ownerActorId\":\"owner\",\"idempotencyKey\":\"key\",\"instructionFiles\":["
                + "{\"name\":\"packages/payments/QWEN.md\",\"text\":\"Pay rules.\"},"
                + "{\"name\":\"AGENTS.md\",\"text\":\"Run lint.\"},"
                + "{\"name\":\"QWEN.md\",\"text\":\" Use tabs. \"}]}"))
                .andExpect(status().isOk());
        assertThat(jdbc.queryForMap(
                "SELECT instructions_revision, instructions_source, instructions_text, instructions_files FROM ma_workspace"))
                .containsEntry("instructions_revision", 1L).containsEntry("instructions_source", "IMPORTED")
                .containsEntry("instructions_text", "--- Context from: QWEN.md ---\nUse tabs.\n"
                        + "--- End of Context from: QWEN.md ---\n\n--- Context from: AGENTS.md ---\nRun lint.\n"
                        + "--- End of Context from: AGENTS.md ---")
                .containsEntry("instructions_files",
                        "{\"revision\":1,\"files\":[{\"name\":\"AGENTS.md\",\"text\":\"Run lint.\"},"
                                + "{\"name\":\"QWEN.md\",\"text\":\"Use tabs.\"},"
                                + "{\"name\":\"packages/payments/QWEN.md\",\"text\":\"Pay rules.\"}],\"truncated\":false}");
        // Retry with the same files in a different order replays the original receipt.
        var reordered = List.of(
                new InstructionTexts.InstructionFile("QWEN.md", " Use tabs. "),
                new InstructionTexts.InstructionFile("AGENTS.md", "Run lint."),
                new InstructionTexts.InstructionFile("packages/payments/QWEN.md", "Pay rules."));
        assertThat(store.materialize("tenant", "workspace", "Name", "owner", "key", reordered).workspaceId())
                .isEqualTo("workspace");
        // Changing even a nested file conflicts on idempotency.
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", List.of(
                new InstructionTexts.InstructionFile("QWEN.md", "Use tabs."),
                new InstructionTexts.InstructionFile("AGENTS.md", "Run lint."),
                new InstructionTexts.InstructionFile("packages/payments/QWEN.md", "Changed."))), "idempotency_conflict");
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", null), "idempotency_conflict");
    }

    @Test
    void ruleFilesAreStoredWithTheWorkspaceAndJoinTheRequestDigestOnlyWhenPresent() throws Exception {
        mvc.perform(operator().content("{\"registeredAliasId\":\"workspace\",\"displayName\":\"Name\","
                + "\"ownerActorId\":\"owner\",\"idempotencyKey\":\"key\",\"ruleFiles\":["
                + "{\"name\":\".qwen/rules/b.md\",\"text\":\"B\"},{\"name\":\".qwen/rules/a.md\",\"text\":\"A\"}]}"))
                .andExpect(status().isOk());
        var a = new WorkspaceRules.RuleFile(".qwen/rules/a.md", "A");
        var b = new WorkspaceRules.RuleFile(".qwen/rules/b.md", "B");
        var rules = new ManagedRulesStore(jdbc, null, null);
        assertThat(rules.rules("tenant", "workspace"))
                .isEqualTo(new ManagedRulesStore.Rules(1L, List.of(a, b), List.of(), false));
        assertThat(jdbc.queryForObject("SELECT instructions_revision FROM ma_workspace", Long.class)).isNull();
        assertThat(store.materialize("tenant", "workspace", "Name", "owner", "key", null, List.of(a, b)).workspaceId())
                .isEqualTo("workspace");
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", null, List.of(a)),
                "idempotency_conflict");
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", List.of(), List.of(a, b)),
                "idempotency_conflict");
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key", null), "idempotency_conflict");

        register("tenant", "plain");
        store.materialize("tenant", "plain", "Name", "owner", "plain-key", null, null);
        assertThat(jdbc.queryForObject("SELECT request_digest FROM ma_request_receipt WHERE idempotency_key = 'plain-key'"
                + " AND namespace = 'EXTERNAL_WORKSPACE'", String.class))
                .isEqualTo(ManagedSchemaKeys.key("plain", "Name", "owner"));
        assertThat(rules.rules("tenant", "plain").revision()).isNull();
    }

    @Test
    void replaysPreUpgradeRootOnlyMaterializationReceiptWhileRejectingNestedDrift() {
        var rootFiles = List.of(
                new InstructionTexts.InstructionFile("QWEN.md", "Use tabs."),
                new InstructionTexts.InstructionFile("AGENTS.md", "Run lint."));
        var receipt = store.materialize("tenant", "workspace", "Name", "owner", "legacy-key", rootFiles);
        String legacyDigest = ManagedSchemaKeys.key("workspace", "Name", "owner",
                InstructionTexts.assemble(rootFiles));
        jdbc.update("UPDATE ma_request_receipt SET request_digest = ? WHERE receipt_key = ?",
                legacyDigest, receipt.materializationId());

        // Identical root-only replay (in either order) succeeds against the durable pre-V11 receipt.
        assertThat(store.materialize("tenant", "workspace", "Name", "owner", "legacy-key", rootFiles))
                .isEqualTo(receipt);
        assertThat(store.materialize("tenant", "workspace", "Name", "owner", "legacy-key", List.of(
                new InstructionTexts.InstructionFile("AGENTS.md", "Run lint."),
                new InstructionTexts.InstructionFile("QWEN.md", "Use tabs."))))
                .isEqualTo(receipt);

        // Adding a nested file or altering root content still fails with idempotency_conflict.
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "legacy-key", List.of(
                new InstructionTexts.InstructionFile("QWEN.md", "Use tabs."),
                new InstructionTexts.InstructionFile("AGENTS.md", "Run lint."),
                new InstructionTexts.InstructionFile("packages/payments/QWEN.md", "Pay rules."))),
                "idempotency_conflict");
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "legacy-key", List.of(
                new InstructionTexts.InstructionFile("QWEN.md", "Use spaces."),
                new InstructionTexts.InstructionFile("AGENTS.md", "Run lint."))),
                "idempotency_conflict");
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "legacy-key", List.of()),
                "idempotency_conflict");
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "legacy-key", null),
                "idempotency_conflict");

        // So does adding rules, which that receipt cannot have covered.
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "legacy-key", rootFiles,
                List.of(new WorkspaceRules.RuleFile(".qwen/rules/base.md", "rule"))), "idempotency_conflict");
        assertThat(jdbc.queryForObject("SELECT rules_revision FROM ma_workspace WHERE workspace_id = 'workspace'",
                Long.class)).isNull();
    }

    @Test
    void managesPrivateExternalWorkspaceAndPreservesHistory() throws Exception {
        String route = "/internal/managed-workspaces/v1/workspace:manage-external";
        String rename = """
                {"workspaceId":"personal","ownerActorId":"owner","operation":"rename","displayName":"After","requestId":"rename"}
                """;
        String remove = """
                {"workspaceId":"personal","ownerActorId":"owner","operation":"remove","requestId":"remove"}
                """;
        registerPrivate("personal", 1);
        mvc.perform(post(route).contentType("application/json").header("X-Qwen-Tenant-Id", "tenant").content(remove))
                .andExpect(status().isForbidden());
        mvc.perform(operator(route).content(remove.replace("remove\"}", "remove\",\"displayName\":null}")))
                .andExpect(status().isBadRequest());
        mvc.perform(operator(route).content(remove.replace("\"owner\"", "\"other\""))).andExpect(status().isConflict());
        mvc.perform(operator(route).content(rename)).andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"));
        assertThat(registry.findReadable("tenant", "owner", "personal").displayName()).isEqualTo("After");
        mvc.perform(operator(route).content(rename.replace("After", "Changed"))).andExpect(status().isConflict());
        store.manage("tenant", "personal", "owner", "rename", "Latest", "next");
        mvc.perform(operator(route).content(rename)).andExpect(status().isOk());
        assertThat(registry.findReadable("tenant", "owner", "personal").displayName()).isEqualTo("Latest");
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id, workspace_generation,"
                + " workspace_storage_id, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref)"
                + " VALUES ('tenant', 'history', 'agent', 1, 1, 'personal', 1, 'personal', '.', 'ctx', 1, 'cfg', 'policy')");
        mvc.perform(operator(route).content(remove)).andExpect(status().isConflict());
        jdbc.update("UPDATE ma_session SET status = 'ARCHIVED' WHERE session_id = 'history'");
        mvc.perform(operator(route).content(remove)).andExpect(status().isOk());
        assertThat(registry.listReadable("tenant", "owner", null, 10)).singleElement()
                .satisfies(row -> {
                    assertThat(row.workspaceId()).isEqualTo("personal");
                    assertThat(row.state()).isEqualTo("REMOVED");
                });
        assertThat(registry.findReadable("tenant", "owner", "personal").canCreateSession()).isFalse();
        var discovery = new WorkspaceDiscoveryController(new WorkspaceDiscoveryService(registry, json), null, properties, null);
        var owner = new TenantContext("tenant", "owner");
        assertThatThrownBy(() -> discovery.webShellGet(owner, new WorkspaceDiscoveryController.GetRequest("personal")))
                .isInstanceOfSatisfying(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(404));
        assertThat(discovery.webShellGet(owner, new WorkspaceDiscoveryController.GetRequest("personal", true))
                .getBody().state()).isEqualTo("removed");
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE session_id = 'history'", String.class)).isEqualTo("ARCHIVED");
        assertThat(registrations.find("tenant", "personal")).isEmpty();
        conflict(() -> store.materialize("tenant", "personal", "Before", "owner", "personal", null), "external_workspace_conflict");
        registerPrivate("replacement", 2);
        mvc.perform(operator(route).content(remove)).andExpect(status().isOk());
        mvc.perform(operator(route).content(remove.replace("\"remove\"}", "\"retry\"}"))).andExpect(status().isOk());
        assertThat(registrations.find("tenant", "replacement").orElseThrow().registrationRevision()).isEqualTo(2L);
        store.manage("tenant", "replacement", "owner", "remove", null, "second-remove");
        registerPrivate("third", 3);
        assertThat(registrations.find("tenant", "third").orElseThrow().registrationRevision()).isEqualTo(3L);
        assertThat(store.findByPhysicalKey("tenant", "provider", "private-root").orElseThrow().workspaceId()).isEqualTo("third");
        assertThat(registry.listReadable("tenant", "owner", null, 10))
                .filteredOn(row -> "ACTIVE".equals(row.state()))
                .singleElement()
                .satisfies(row -> assertThat(row.workspaceId()).isEqualTo("third"));
    }

    @Test
    void removalExemptsSettledChildRelayAndChannelIngressButRefusesLiveOrUndecidedWork() {
        registerPrivate("personal", 1);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id, workspace_generation,"
                + " workspace_storage_id, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref, status)"
                + " VALUES ('tenant', 'history', 'agent', 1, 1, 'personal', 1, 'personal', '.', 'ctx', 1, 'cfg', 'policy', 'ARCHIVED')");
        for (String[] op : List.of(
                new String[]{"child-done", "CHILD_SESSION_START", "done"},
                new String[]{"channel-admitted", "CHANNEL_INGRESS", "admitted"})) {
            jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                            + " tenant_id, session_id, workspace_id, target_kind, target_id, request_digest, request_json, state, phase,"
                            + " delivery_state, gmt_create, gmt_modified)"
                            + " VALUES (?, 'SESSION', 'history', ?, ?, 'tenant', 'history', 'personal', 'SESSION', ?,"
                            + " 'digest', '{}', ?, 'PENDING', 'PENDING', 1, 1)",
                    op[0] + "-ref", op[0], op[1], "c".repeat(64), op[2]);
        }
        store.manage("tenant", "personal", "owner", "remove", null, "remove-settled");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace WHERE tenant_id = 'tenant' AND workspace_id = 'personal'", String.class))
                .isEqualTo("REMOVED");

        registerPrivate("busy", 1);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id, workspace_generation,"
                + " workspace_storage_id, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref, status)"
                + " VALUES ('tenant', 'busy-history', 'agent', 1, 1, 'busy', 1, 'busy', '.', 'ctx', 1, 'cfg', 'policy', 'ARCHIVED')");
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                        + " tenant_id, session_id, workspace_id, target_kind, target_id, request_digest, request_json, state, phase,"
                        + " delivery_state, gmt_create, gmt_modified)"
                        + " VALUES ('other-op-ref', 'SESSION', 'busy-history', 'other-op', 'CLOSE', 'tenant', 'busy-history', 'busy',"
                        + " 'SESSION', ?, 'digest', '{}', 'done', 'PENDING', 'PENDING', 1, 1)", "d".repeat(64));
        conflict(() -> store.manage("tenant", "busy", "owner", "remove", null, "busy-remove-1"), "external_workspace_conflict");
        jdbc.update("DELETE FROM ma_operation WHERE operation_id = 'other-op'");
        jdbc.update("INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id, revision, gmt_create,"
                + " record_kind, state, action_id, action_version, options_json)"
                + " VALUES ('tenant', 'busy-history', 'action', 'act-1', 1, 1, 'ACTION', 'requested', 'act-1', 1, '{}')");
        conflict(() -> store.manage("tenant", "busy", "owner", "remove", null, "busy-remove-2"), "external_workspace_conflict");
        jdbc.update("UPDATE ma_session_record SET state = 'decided' WHERE record_id = 'act-1'");
        store.manage("tenant", "busy", "owner", "remove", null, "busy-remove-3");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace WHERE tenant_id = 'tenant' AND workspace_id = 'busy'", String.class))
                .isEqualTo("REMOVED");
    }

    @Test
    void removalIgnoresExpiredImportOperationsAndRecoveryBlockedTurns() {
        registerPrivate("personal", 1);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id, workspace_generation,"
                + " workspace_storage_id, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref, status)"
                + " VALUES ('tenant', 'history', 'agent', 1, 1, 'personal', 1, 'personal', '.', 'ctx', 1, 'cfg', 'policy', 'ARCHIVED')");
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                        + " tenant_id, session_id, workspace_id, target_kind, target_id, request_digest, request_json, state, phase,"
                        + " delivery_state, gmt_create, gmt_modified)"
                        + " VALUES ('import-ref', 'SESSION', 'history', 'import-op', 'SESSION_IMPORT', 'tenant', 'history', 'personal',"
                        + " 'SESSION', ?, 'digest', '{}', 'EXPIRED', 'PENDING', 'PENDING', 1, 1)", "e".repeat(64));
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                        + " error_code, gmt_create, gmt_modified) VALUES ('tenant', 'history', 'turn', 'prompt', '{}', ?,"
                        + " 'ACCEPTED', 'hosted_workflow_recovery_blocked', 1, 1)", "f".repeat(71));
        store.manage("tenant", "personal", "owner", "remove", null, "remove-expired");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace WHERE tenant_id = 'tenant' AND workspace_id = 'personal'", String.class))
                .isEqualTo("REMOVED");
    }

    @Test
    void removalGatesSchedulesOnLifecycleStateRatherThanEnabledFlag() {
        for (String state : List.of("retired", "live")) {
            boolean enabled = state.equals("retired");
            String id = "sched-" + state;
            registerPrivate(id, 1);
            jdbc.update("INSERT INTO ma_schedule (tenant_id, schedule_id, session_id, workspace_id, actor_id,"
                            + " record_revision, definition_revision, definition_digest, goal, cron, timezone,"
                            + " session_mode, overlap, catch_up, catch_up_limit, is_enabled, state, armed_at,"
                            + " fence, gmt_create, gmt_modified) VALUES ('tenant', ?, ?, ?, 'owner', 1, 1, ?,"
                            + " 'goal', '0 2 * * *', 'UTC', 'persistent', 'skip', 'none', NULL, ?, ?, 1, 0, 1, 1)",
                    id + "-row", "session-" + id, id, "0".repeat(64), enabled, state);
            if (enabled) {
                store.manage("tenant", id, "owner", "remove", null, "remove-" + id);
            } else {
                conflict(() -> store.manage("tenant", id, "owner", "remove", null, "remove-" + id),
                        "external_workspace_conflict");
            }
        }
    }

    @Test
    void deterministicMaterializeKeyReplayKeepsCurrentNameForOwnerOnly() {
        registrations.registerExternalStorage("tenant", "personal:storage", new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("provider", "private-root", 1),
                new ExternalStorageRegistration.StorageAlias("personal", "/private/personal", "/private/personal",
                        "session", "owner", true)));
        String key = "pw-workspace-" + "a".repeat(32);
        store.materialize("tenant", "personal", "Initial", "owner", key, null);
        assertThat(store.materialize("tenant", "personal", "LateSlowName", "owner", key, null).displayName())
                .isEqualTo("Initial");
        store.manage("tenant", "personal", "owner", "rename", "UserRename", "rename-1");
        assertThat(store.materialize("tenant", "personal", "LateSlowName", "owner", key, null).displayName())
                .isEqualTo("UserRename");
        assertThat(store.materialize("tenant", "personal", "Initial", "owner", key, null).displayName())
                .isEqualTo("UserRename");
        assertThat(jdbc.queryForObject("SELECT display_name FROM ma_workspace WHERE tenant_id = 'tenant' AND workspace_id = 'personal'", String.class))
                .isEqualTo("UserRename");
        conflict(() -> store.materialize("tenant", "personal", "Hijack", "stranger", key, null), "idempotency_conflict");
        conflict(() -> store.materialize("tenant", "personal", "Other", "owner", "regular-key", null), "external_workspace_conflict");

        registrations.registerExternalStorage("tenant", "personal2:storage", new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("provider", "private-root-2", 1),
                new ExternalStorageRegistration.StorageAlias("personal2", "/private/personal2", "/private/personal2",
                        "session", "owner", true)));
        store.materialize("tenant", "personal2", "LegacyA", "owner", "pw-workspace-abc:workspace", null);
        conflict(() -> store.materialize("tenant", "personal2", "LegacyB", "owner", "pw-workspace-abc:workspace", null), "idempotency_conflict");
        assertThat(jdbc.queryForObject("SELECT display_name FROM ma_workspace WHERE tenant_id = 'tenant' AND workspace_id = 'personal2'", String.class))
                .isEqualTo("LegacyA");
    }

    @Test
    void deterministicMaterializeKeyAdoptsLegacyMaterializedWorkspaceWithMatchingOwner() {
        registerPrivate("legacyw", 1);
        store.manage("tenant", "legacyw", "owner", "rename", "UserJavaName", "rename-legacy-1");
        String key = "pw-workspace-" + "b".repeat(32);
        var adopted = store.materialize("tenant", "legacyw", "NewClientName", "owner", key, null);
        assertThat(adopted.workspaceId()).isEqualTo("legacyw");
        assertThat(adopted.displayName()).isEqualTo("UserJavaName");
        assertThat(store.materialize("tenant", "legacyw", "OtherLabel", "owner", key, null).displayName())
                .isEqualTo("UserJavaName");
        assertThat(jdbc.queryForObject("SELECT display_name FROM ma_workspace WHERE tenant_id = 'tenant' AND workspace_id = 'legacyw'", String.class))
                .isEqualTo("UserJavaName");
        conflict(() -> store.materialize("tenant", "legacyw", "StrangerName", "stranger", "pw-workspace-" + "c".repeat(32), null),
                "external_workspace_conflict");
        assertThat(jdbc.queryForObject("SELECT display_name FROM ma_workspace WHERE tenant_id = 'tenant' AND workspace_id = 'legacyw'", String.class))
                .isEqualTo("UserJavaName");
    }

    @Test
    void workerRegistrationRecoversOnlyMatchingLegacyStorage() {
        var identity = new ExternalStorageRegistration.ExternalStorageIdentity("provider", "private-storage-only", 1);
        var original = new ExternalStorageRegistration(identity, new ExternalStorageRegistration.StorageAlias(
                "personal", "/personal/personal", "/personal/personal", "session", "owner", true));
        registrations.registerExternalStorage("tenant", "lost:storage", original);
        registrations.updateExternalStorageCapabilities("tenant", "provider", "personal", true);
        String key = "pw-storage-" + "a".repeat(32);
        var changed = new ExternalStorageRegistration(identity, new ExternalStorageRegistration.StorageAlias(
                "personal", "/personal/personal", "/personal/personal", "workspace", "owner", true));
        conflict(() -> registrations.registerExternalStorage("tenant", key, changed), "alias_conflict");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
        var recovered = registrations.registerExternalStorage("tenant", key, original);
        assertThat(registrations.registerExternalStorage("tenant", key, original)).isEqualTo(recovered);
        assertThat(registrations.find("tenant", "personal").orElseThrow().foregroundShellSupported()).isTrue();
        conflict(() -> registrations.registerExternalStorage("tenant", key, changed), "idempotency_conflict");
    }

    @Test
    void deterministicMaterializeKeyWithRulesReplaysNameAgnostically() {
        registrations.registerExternalStorage("tenant", "rulepw:storage", new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("provider", "rulepw-root", 1L),
                new ExternalStorageRegistration.StorageAlias("rulepw", "/private/rulepw", "/private/rulepw",
                        "session", "owner", true)));
        String key = "pw-workspace-" + "f".repeat(32);
        var rules = List.of(new WorkspaceRules.RuleFile(".qwen/rules/a.md", "A"));
        var created = store.materialize("tenant", "rulepw", "Initial", "owner", key, null, rules);
        var replayed = store.materialize("tenant", "rulepw", "Renamed", "owner", key, null, rules);
        assertThat(replayed.displayName()).isEqualTo(created.displayName());
        assertThat(replayed.materializationId()).isEqualTo(created.materializationId());
        conflict(() -> store.materialize("tenant", "rulepw", "Initial", "owner", key, null,
                List.of(new WorkspaceRules.RuleFile(".qwen/rules/a.md", "B"))), "idempotency_conflict");
    }

    @Test
    void workerRegistrationAdoptsUnmaterializedRebindStorageUnderLegacyKey() {
        var identity = new ExternalStorageRegistration.ExternalStorageIdentity("provider", "private-root", 2L);
        var registration = new ExternalStorageRegistration(identity, new ExternalStorageRegistration.StorageAlias(
                "rebind", "/private/rebind", "/private/rebind", "session", "owner", true));
        registrations.registerExternalStorage("tenant", "pw-reg-rebind:storage", registration);
        String key = "pw-storage-" + "c".repeat(32);
        var recovered = registrations.registerExternalStorage("tenant", key, registration);
        assertThat(recovered).isEqualTo(registrations.registerExternalStorage("tenant", key, registration));
        assertThat(registrations.find("tenant", "rebind").orElseThrow().registrationRevision()).isEqualTo(2L);
        var changed = new ExternalStorageRegistration(identity, new ExternalStorageRegistration.StorageAlias(
                "rebind", "/private/rebind", "/private/rebind", "workspace", "owner", true));
        conflict(() -> registrations.registerExternalStorage("tenant", "pw-storage-" + "e".repeat(32), changed),
                "alias_conflict");
    }

    @Test
    void deterministicMaterializeKeyAdoptsStorageOnlyLegacyPartialCommit() {
        registrations.registerExternalStorage("tenant", "storageonly:storage", new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("provider", "private-storage-only", 1),
                new ExternalStorageRegistration.StorageAlias("storageonly", "/private/storageonly", "/private/storageonly",
                        "session", "owner", true)));
        String key = "pw-workspace-" + "d".repeat(32);
        var created = store.materialize("tenant", "storageonly", "RetryLabel", "owner", key, null);
        assertThat(created.workspaceId()).isEqualTo("storageonly");
        assertThat(created.displayName()).isEqualTo("RetryLabel");
        assertThat(store.materialize("tenant", "storageonly", "AnotherLabel", "owner", key, null).displayName())
                .isEqualTo("RetryLabel");
    }

    @Test
    void refusesSharedForeignRevokedAndFencedExternalWorkspaces() {
        store.materialize("tenant", "workspace", "Shared", "owner", "shared", null);
        conflict(() -> store.manage("tenant", "workspace", "owner", "remove", null, "k"), "external_workspace_conflict");
        registerPrivate("personal", 1);
        conflict(() -> store.manage("foreign", "personal", "owner", "remove", null, "k"), "external_workspace_conflict");
        jdbc.update("UPDATE ma_storage SET fence_operation_id = 'busy' WHERE storage_id = 'personal'");
        conflict(() -> store.manage("tenant", "personal", "owner", "remove", null, "k"), "external_workspace_conflict");
        jdbc.update("UPDATE ma_storage SET fence_operation_id = NULL WHERE storage_id = 'personal'");
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE workspace_id = 'personal'");
        conflict(() -> store.manage("tenant", "personal", "owner", "remove", null, "k"), "external_workspace_conflict");
        assertThat(registrations.find("tenant", "personal")).isPresent();
    }

    private void registerPrivate(String workspace, long revision) {
        registrations.registerExternalStorage("tenant", workspace + ":storage", new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("provider", "private-root", revision),
                new ExternalStorageRegistration.StorageAlias(workspace, "/private/" + workspace, "/private/" + workspace,
                        "session", "owner", true)));
        store.materialize("tenant", workspace, "Before", "owner", workspace, null);
    }

    private void register(String tenant, String workspace) {
        registrations.registerExternalStorage(tenant, "registration-" + workspace,
                new ExternalStorageRegistration(new ExternalStorageRegistration.ExternalStorageIdentity("provider", tenant + "-" + workspace, 1),
                        new ExternalStorageRegistration.StorageAlias(workspace, "/aliases/" + tenant + "/" + workspace, "/worker/workspace")));
    }

    private MockHttpServletRequestBuilder operator() {
        return operator(ROUTE);
    }

    private MockHttpServletRequestBuilder operator(String route) {
        return post(route).contentType("application/json").header("X-Qwen-Tenant-Id", "tenant")
                .header("Authorization", "Bearer operator-secret").with(request -> {
                    request.setLocalAddr("127.0.0.1");
                    request.setRemoteAddr("127.0.0.1");
                    return request;
                });
    }

    private String body(String alias, String name, String owner, String key, String requestId) throws Exception {
        return json.writeValueAsString(new ExternalStorageRegistrationController.MaterializeRequest(alias, name, owner,
                key, requestId, null, null));
    }

    private void assertNoExecution() {
        for (String table : List.of("ma_session", "ma_turn", "ma_runtime_binding")) {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM " + table, Integer.class)).isZero();
        }
    }

    private static void conflict(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
