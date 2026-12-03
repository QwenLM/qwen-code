package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.catalog.ManagedAgentDefinitionService;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection.TaskProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RenewWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionAdmissionStore.CreationDeadlockException;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.model.ApiModels.AgentDefinitionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayWindow;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRepositoryContract;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.aopalliance.intercept.MethodInterceptor;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.MethodOrderer;
import org.junit.jupiter.api.Order;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestMethodOrder;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.dao.PessimisticLockingFailureException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;
import org.springframework.transaction.interceptor.TransactionInterceptor;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Supplier;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
class ManagedAgentMySqlIT {
    private com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase
            database;
    private String originalUrl;

    @org.junit.jupiter.api.BeforeEach
    void isolateDatabase() {
        originalUrl = System.getProperty("mysql.url");
        database =
                new com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase();
        System.setProperty("mysql.url", ((DriverManagerDataSource) database.source()).getUrl());
    }

    @org.junit.jupiter.api.AfterEach
    void removeDatabase() {
        if (originalUrl != null) {
            System.setProperty("mysql.url", originalUrl);
        }
        if (database != null) {
            database.close();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"TASK", "SESSION"})
    void latestTurnIgnoresOtherStreamsWithTheSameSequence(String streamKind) {
        var source = dataSource();
        Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
        ManagedTurnQueryTest.assertLatestTurnStreamIsolation(
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source),
                new ObjectMapper(), streamKind);
    }

    @Test
    void concurrentUnboundCreatesReplayForTheirOwnerOnMySql() throws Exception {
        var source = dataSource();
        Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
        var reservationWritten = new CountDownLatch(1);
        var resumeCreator = new CountDownLatch(1);
        var creatorCommitted = new CountDownLatch(1);
        var deadlockVictims = new AtomicInteger();
        var modeInsertsAfterCommit = new AtomicInteger();
        var jdbc = new ManagedSchemaJdbcTemplate(source) {
            @Override
            public int update(String sql, Object... args) {
                boolean modeInsert = sql.startsWith("INSERT INTO ma_request_receipt")
                        && "SESSION_CREATE_MODE".equals(args[1]);
                if (modeInsert && creatorCommitted.getCount() == 0) {
                    modeInsertsAfterCommit.incrementAndGet();
                }
                int rows;
                try {
                    rows = super.update(sql, args);
                } catch (PessimisticLockingFailureException error) {
                    if (error.getMostSpecificCause() instanceof SQLException cause && cause.getErrorCode() == 1213) {
                        deadlockVictims.incrementAndGet();
                    }
                    throw error;
                }
                if (modeInsert) {
                    reservationWritten.countDown();
                    try {
                        assertThat(resumeCreator.await(15, TimeUnit.SECONDS)).isTrue();
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                        throw new AssertionError(error);
                    }
                }
                return rows;
            }
        };
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var harnessRules = new SdkHarnessRules();
        var store = VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                ignored -> {}, registry, new ManagedAgentProperties(), harnessRules);
        var transactions = new TransactionInterceptor();
        transactions.setTransactionManager(new DataSourceTransactionManager(source));
        transactions.setTransactionAttributeSource(new AnnotationTransactionAttributeSource());
        var factory = new ProxyFactory(store);
        factory.addAdvice((MethodInterceptor) invocation -> {
            try {
                return invocation.proceed();
            } catch (CreationDeadlockException error) {
                // TransactionInterceptor sits inside this outer advice, so the victim transaction
                // has already rolled back before exposing the failure after the winner commits.
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                assertThat(creatorCommitted.await(15, TimeUnit.SECONDS)).isTrue();
                throw error;
            }
        });
        factory.addAdvice(transactions);
        var transactionalStore = (AgentStateStore) factory.getProxy();
        var service = new ManagedAgentService(transactionalStore, new RequestDigests(), null,
                new UnavailableHarnessConnector(), registry, harnessRules);
        // For this tenant and same-key, the command receipt hash sorts before the mode receipt hash
        // in uk_ma_request_receipt_business_key, so the creator's command insert lands in the gap
        // locked by waiting duplicate mode inserts and triggers InnoDB 1213 deadlocks.
        String tenant = "00000000-0000-0000-0000-000000000001";
        String schema = jdbc.queryForObject("SELECT DATABASE()", String.class);
        Supplier<CommandAdmission> create = () -> {
            var admission = service.createSession(tenant, "Actor", "same-key",
                    "qwen-code", null, "Owned", Map.of(), List.of(), null);
            if (!admission.replayed()) {
                creatorCommitted.countDown();
            }
            return admission;
        };
        int callers = 8;
        List<CommandAdmission> admissions = new ArrayList<>();
        try (var executor = Executors.newFixedThreadPool(callers)) {
            var pending = new ArrayList<CompletableFuture<CommandAdmission>>();
            pending.add(CompletableFuture.supplyAsync(create, executor));
            try {
                assertThat(reservationWritten.await(10, TimeUnit.SECONDS)).isTrue();
                for (int index = 1; index < callers; index++) {
                    pending.add(CompletableFuture.supplyAsync(create, executor));
                }
                MySqlLockProbe.awaitLockWaits(jdbc, schema, callers - 1, "duplicate creation-mode inserts");
            } finally {
                resumeCreator.countDown();
            }
            for (var request : pending) {
                admissions.add(request.get(20, TimeUnit.SECONDS));
            }
        }
        assertThat(deadlockVictims.get()).isPositive();
        assertThat(modeInsertsAfterCommit).hasValue(0);
        String sessionId = admissions.getFirst().sessionId();
        assertThat(admissions).extracting(CommandAdmission::sessionId).containsOnly(sessionId);
        assertThat(admissions).filteredOn(CommandAdmission::replayed).hasSize(callers - 1);
        assertThat(store.listSessions(tenant, "Actor", null, null, 10).sessions())
                .extracting(session -> session.sessionId()).containsExactly(sessionId);
        assertThat(store.listSessions(tenant, "actor", null, null, 10).sessions()).isEmpty();
        assertThatThrownBy(() -> transactionalStore.insertSessionCommand(tenant, "actor", "CREATE_SESSION", "same-key",
                "changed-digest", "qwen-code", null, "Changed", List.of(), null))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
    }

    @Test
    void concurrentUnboundCreatesRecoverWithoutCommitBarrierOnMySql() throws Exception {
        var source = dataSource();
        Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
        var reservationWritten = new CountDownLatch(1);
        var resumeCreator = new CountDownLatch(1);
        var deadlockVictims = new AtomicInteger();
        var jdbc = new ManagedSchemaJdbcTemplate(source) {
            @Override
            public int update(String sql, Object... args) {
                boolean modeInsert = sql.startsWith("INSERT INTO ma_request_receipt")
                        && "SESSION_CREATE_MODE".equals(args[1]);
                int rows;
                try {
                    rows = super.update(sql, args);
                } catch (PessimisticLockingFailureException error) {
                    if (error.getMostSpecificCause() instanceof SQLException cause && cause.getErrorCode() == 1213) {
                        deadlockVictims.incrementAndGet();
                    }
                    throw error;
                }
                if (modeInsert) {
                    reservationWritten.countDown();
                    try {
                        assertThat(resumeCreator.await(15, TimeUnit.SECONDS)).isTrue();
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                        throw new AssertionError(error);
                    }
                }
                return rows;
            }
        };
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var harnessRules = new SdkHarnessRules();
        var store = VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                ignored -> {}, registry, new ManagedAgentProperties(), harnessRules);
        var transactions = new TransactionInterceptor();
        transactions.setTransactionManager(new DataSourceTransactionManager(source));
        transactions.setTransactionAttributeSource(new AnnotationTransactionAttributeSource());
        var factory = new ProxyFactory(store);
        factory.addAdvice(transactions);
        var transactionalStore = (AgentStateStore) factory.getProxy();
        var service = new ManagedAgentService(transactionalStore, new RequestDigests(), null,
                new UnavailableHarnessConnector(), registry, harnessRules);
        String tenant = "00000000-0000-0000-0000-000000000001";
        String schema = jdbc.queryForObject("SELECT DATABASE()", String.class);
        Supplier<CommandAdmission> create = () -> service.createSession(tenant, "Actor", "same-key",
                "qwen-code", null, "Owned", Map.of(), List.of(), null);
        int callers = 8;
        List<CommandAdmission> admissions = new ArrayList<>();
        try (var executor = Executors.newFixedThreadPool(callers)) {
            var pending = new ArrayList<CompletableFuture<CommandAdmission>>();
            pending.add(CompletableFuture.supplyAsync(create, executor));
            try {
                assertThat(reservationWritten.await(10, TimeUnit.SECONDS)).isTrue();
                for (int index = 1; index < callers; index++) {
                    pending.add(CompletableFuture.supplyAsync(create, executor));
                }
                MySqlLockProbe.awaitLockWaits(jdbc, schema, callers - 1, "duplicate creation-mode inserts");
            } finally {
                resumeCreator.countDown();
            }
            for (var request : pending) {
                admissions.add(request.get(20, TimeUnit.SECONDS));
            }
        }
        assertThat(deadlockVictims.get()).isPositive();
        String sessionId = admissions.getFirst().sessionId();
        assertThat(admissions).extracting(CommandAdmission::sessionId).containsOnly(sessionId);
        assertThat(admissions).filteredOn(CommandAdmission::replayed).hasSize(callers - 1);
        assertThat(store.listSessions(tenant, "Actor", null, null, 10).sessions())
                .extracting(session -> session.sessionId()).containsExactly(sessionId);
    }

    @Test
    void concurrentUnboundCreatesAgainstWorkspaceKeyConflictWithoutDeadlockOnMySql() throws Exception {
        var source = dataSource();
        Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
        int callers = 8;
        var modeWritten = new CountDownLatch(1);
        var resumeBoundCreator = new CountDownLatch(1);
        var allHoldSharedModeLock = new CyclicBarrier(callers);
        var deadlocks = new AtomicInteger();
        var jdbc = new ManagedSchemaJdbcTemplate(source) {
            @Override
            public int update(String sql, Object... args) {
                boolean modeInsert = sql.startsWith("INSERT INTO ma_request_receipt")
                        && "SESSION_CREATE_MODE".equals(args[1]);
                try {
                    int rows = super.update(sql, args);
                    if (modeInsert) {
                        modeWritten.countDown();
                        try {
                            assertThat(resumeBoundCreator.await(15, TimeUnit.SECONDS)).isTrue();
                        } catch (InterruptedException error) {
                            Thread.currentThread().interrupt();
                            throw new AssertionError(error);
                        }
                    }
                    return rows;
                } catch (DuplicateKeyException duplicate) {
                    if (modeInsert) {
                        try {
                            allHoldSharedModeLock.await(15, TimeUnit.SECONDS);
                        } catch (Exception barrierError) {
                            throw new AssertionError(barrierError);
                        }
                    }
                    throw duplicate;
                }
            }
        };
        // For this tenant, actor and bound-key, the actor creation receipt hash sorts after the
        // mode receipt hash so the bound creator commits cleanly and wakes all waiting unbound
        // callers together with shared locks on the mode row.
        String tenant = "00000000-0000-0000-0000-000000000003";
        String schema = jdbc.queryForObject("SELECT DATABASE()", String.class);
        jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                + "display_name,config_ref,policy_ref,state) VALUES (?,'ws',1,'storage','Workspace',?,?,'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,'ws',?,'OWNER')",
                tenant, "actor".getBytes(StandardCharsets.UTF_8));
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var harnessRules = new SdkHarnessRules();
        var store = VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                ignored -> {}, registry, new ManagedAgentProperties(), harnessRules);
        var transactions = new TransactionInterceptor();
        transactions.setTransactionManager(new DataSourceTransactionManager(source));
        transactions.setTransactionAttributeSource(new AnnotationTransactionAttributeSource());
        var factory = new ProxyFactory(store);
        factory.addAdvice((MethodInterceptor) invocation -> {
            try {
                return invocation.proceed();
            } catch (CreationDeadlockException error) {
                deadlocks.incrementAndGet();
                throw error;
            }
        });
        factory.addAdvice(transactions);
        var transactionalStore = (AgentStateStore) factory.getProxy();
        var service = new ManagedAgentService(transactionalStore, new RequestDigests(), null,
                new UnavailableHarnessConnector(), registry, harnessRules);
        List<Throwable> failures = new ArrayList<>();
        try (var executor = Executors.newFixedThreadPool(callers + 1)) {
            var boundCreator = CompletableFuture.supplyAsync(() -> transactionalStore.insertWorkspaceSessionCommand(
                    SessionCreationCommand.builder()
                            .tenantId(tenant)
                            .actorId("actor")
                            .idempotencyKey("bound-key")
                            .requestDigest("bound-digest")
                            .agentId("qwen-code")
                            .selection(new WorkspaceSelection("ws", "."))
                            .build()), executor);
            List<CompletableFuture<Throwable>> pending;
            try {
                assertThat(modeWritten.await(10, TimeUnit.SECONDS)).isTrue();
                pending = IntStream.range(0, callers)
                        .mapToObj(index -> CompletableFuture.supplyAsync(() -> {
                            try {
                                service.createSession(tenant, "actor", "bound-key",
                                        "qwen-code", null, "Unbound", Map.of(), List.of(), null);
                                return null;
                            } catch (Throwable error) {
                                return error;
                            }
                        }, executor))
                        .toList();
                MySqlLockProbe.awaitLockWaits(jdbc, schema, callers, "duplicate creation-mode inserts");
            } finally {
                resumeBoundCreator.countDown();
            }
            assertThat(boundCreator.get(20, TimeUnit.SECONDS).replayed()).isFalse();
            for (var request : pending) {
                failures.add(request.get(20, TimeUnit.SECONDS));
            }
        }
        assertThat(deadlocks).hasValue(0);
        assertThat(failures).hasSize(callers).allSatisfy(error -> assertThat(error)
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        managed -> assertThat(managed.getCode()).isEqualTo("idempotency_conflict")));
    }

    @ParameterizedTest
    @ValueSource(strings = {"default", "auto-edit", "yolo"})
    @Order(0)
    void freezesInitialCatalogModelAndApprovalInOneTransaction(String mode) {
        var source = dataSource();
        Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
        JdbcTemplate jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        String tenant = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                + "display_name,config_ref,policy_ref,state) VALUES (?,'ws',1,'storage','Workspace',?,?,'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role) VALUES (?,'ws',?,'OWNER')",
                tenant, "actor".getBytes(StandardCharsets.UTF_8));
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, "storage", "/tmp/initial-model")));
        properties.setModelCatalog(List.of("model-a", "model-b").stream().map(id -> {
            var option = new ManagedAgentProperties.ModelOption();
            option.setModelId(id);
            return option;
        }).toList());
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        for (String model : List.of("model-a", "model-b")) {
            var input = List.<Map<String, Object>>of(Map.of("type", "input_text", "text", "first"));
            var admitted = transactions.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor")
                    .idempotencyKey(model)
                    .requestDigest("digest-" + model)
                    .agentId("qwen-code")
                    .input(input)
                    .payloadDigest(com.alibaba.qwen.code.daemon.SubmitHarnessTurn.computePayloadDigest(input))
                    .selection(new com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection("ws", "."))
                    .requestedApprovalMode(mode)
                    .approvalSelectionSupported(true)
                    .modelId(model)
                    .build()));
            assertThat(jdbc.queryForMap("SELECT model_id,model_revision,approval_mode,approval_revision FROM ma_turn"
                    + " WHERE tenant_id=? AND session_id=?", tenant, admitted.sessionId()))
                    .containsEntry("model_id", model).containsEntry("model_revision", 1L)
                    .containsEntry("approval_mode", mode).containsEntry("approval_revision", 0L);
            assertThat(store.requireSession(tenant, admitted.sessionId()).agentDefinitionDigest()).isNull();
        }
    }

    private static final AgentDefinitionRequest DEFINITION =
            new AgentDefinitionRequest(
                    Map.of("id", "test-model"),
                    "Review the change.",
                    List.of(Map.of("name", "read_file")),
                    null,
                    null,
                    null,
                    Map.of("mode", "default"),
                    null,
                    null);

    @Test
    @Order(1)
    void initializesAndExercisesStoresOnMySql() throws IOException {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        String runId = UUID.randomUUID().toString().substring(0, 8);
        ManagedAgentStore store =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc,
                        new ObjectMapper(),
                        Clock.systemUTC(),
                        ignored -> {},
                        new JdbcManagedWorkspaceRegistry(jdbc),
                        new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String createTenant = "mysql-create-mode-" + runId;
        store.insertSessionCommand(
                createTenant,
                "CREATE_SESSION",
                "create-mode",
                "digest",
                "qwen-code",
                null,
                null,
                List.of(),
                null);
        assertThatThrownBy(
                        () ->
                                store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                                        .tenantId(createTenant)
                                        .actorId("actor")
                                        .idempotencyKey("create-mode")
                                        .requestDigest("bound-digest")
                                        .agentId("qwen-code")
                                        .selection(new com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection("ws-a", "."))
                                        .build()))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        String tenant = "mysql-projection-" + runId;
        List<Map<String, Object>> input = List.of(Map.of("type", "text", "text", "hello"));
        Admission admission =
                store.insertSessionCommand(
                        tenant,
                        "CREATE_SESSION",
                        "mysql-create",
                        "sha256:" + "a".repeat(64),
                        "qwen-code",
                        null,
                        null,
                        input,
                        "sha256:" + "b".repeat(64));
        String assistantItem = "item_" + admission.turnId() + "_assistant";
        String part = "part_" + admission.turnId() + "_output_text";
        store.appendPublicEventIfAbsent(
                tenant,
                admission.sessionId(),
                admission.turnId(),
                "item.output_text.delta",
                Map.of("itemId", assistantItem, "contentPartId", part, "text", "hel"),
                false,
                "mysql:1");
        store.appendPublicEventIfAbsent(
                tenant,
                admission.sessionId(),
                admission.turnId(),
                "item.output_text.delta",
                Map.of("itemId", assistantItem, "contentPartId", part, "text", "lo"),
                false,
                "mysql:2");
        store.appendPublicEventIfAbsent(
                tenant,
                admission.sessionId(),
                admission.turnId(),
                "item.tool_call.updated",
                Map.of("toolCallId", "legacy-tool", "name", "read_file", "status", "completed"),
                false,
                "mysql:legacy-tool");
        store.appendPublicEventIfAbsent(
                tenant,
                admission.sessionId(),
                admission.turnId(),
                "turn.completed",
                Map.of(),
                true,
                "mysql:3");

        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED', completed_at = ? WHERE tenant_id = ? AND session_id = ?", System.currentTimeMillis(), tenant, admission.sessionId());
        assertThat(store.materializeNextBatch(tenant, admission.sessionId(), 200).advanced())
                .isTrue();
        assertThat(store.advanceReplayFloor(tenant, admission.sessionId(), Long.MAX_VALUE))
                .isEqualTo(new ReplayWindow(6, 6));
        assertThat(store.findReplayWindow(tenant, admission.sessionId()))
                .isEqualTo(new ReplayWindow(6, 6));
        assertThat(store.findMessagePage(tenant, admission.sessionId(), null, 100, false))
                .satisfies(
                        snapshot -> {
                            assertThat(snapshot.coveredSequence()).isEqualTo(6);
                            assertThat(snapshot.items())
                                    .hasSize(3)
                                    .filteredOn(item -> "assistant".equals(item.role()))
                                    .filteredOn(item -> "message".equals(item.type()))
                                    .singleElement()
                                    .satisfies(
                                            item -> {
                                                assertThat(item.status()).isEqualTo("completed");
                                                assertThat(item.content())
                                                        .singleElement()
                                                        .extracting(content -> content.text())
                                                        .isEqualTo("hello");
                                            });
                            assertThat(snapshot.items())
                                    .filteredOn(item -> "tool_call".equals(item.type()))
                                    .singleElement()
                                    .satisfies(
                                            item -> {
                                                assertThat(item.status()).isEqualTo("completed");
                                                assertThat(item.attributes())
                                                        .containsEntry("toolCallId", "legacy-tool");
                                            });
                        });
        assertThat(store.materializeNextBatch(tenant, admission.sessionId(), 200).advanced())
                .isFalse();

        TransactionTemplate transactions =
                new TransactionTemplate(new DataSourceTransactionManager(dataSource));
        JdbcManagedSessionStore firstInstance = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        JdbcManagedSessionStore secondInstance = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String storeTenant = "mysql-private-store-" + runId;
        String sessionId = "mysql-private-session-" + runId;
        String workspaceId = "mysql-private-workspace-" + runId;
        String tokenA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        String tokenB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        WriterGrant firstGrant =
                inTransaction(
                        transactions,
                        () ->
                                firstInstance.acquireWriter(
                                        storeTenant,
                                        sessionId,
                                        tokenA,
                                        new AcquireWriterRequest(
                                                workspaceId, "writer-a", 60_000L)));
        assertThat(firstGrant.writerGeneration()).isEqualTo(1);
        assertThatThrownBy(
                        () ->
                                inTransaction(
                                        transactions,
                                        () ->
                                                secondInstance.acquireWriter(
                                                        storeTenant,
                                                        sessionId,
                                                        tokenB,
                                                        new AcquireWriterRequest(
                                                                workspaceId, "writer-b", 60_000L))))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error ->
                                assertThat(error.getCode())
                                        .isEqualTo("managed_session_writer_conflict"));

        String genesisRecords =
                "{\"subtype\":\"session_execution_engine\"}\n"
                        + "{\"subtype\":"
                        + "\"managed_session_header_v1\"}\n";
        byte[] resourceBytes = "mysql-resource".getBytes(StandardCharsets.UTF_8);
        CommitTransactionRequest genesis =
                new CommitTransactionRequest(
                        workspaceId,
                        "writer-a",
                        1,
                        0,
                        0,
                        "mysql-genesis-transaction",
                        "session.create",
                        "mysql-genesis-command",
                        sha256(genesisRecords),
                        0,
                        0,
                        0,
                        null,
                        null,
                        null,
                        0,
                        null,
                        2,
                        Base64.getEncoder()
                                .encodeToString(genesisRecords.getBytes(StandardCharsets.UTF_8)),
                        sha256(genesisRecords),
                        List.of(
                                new CommitResource(
                                        "mysql-resource",
                                        "managed-context",
                                        1,
                                        resourceBytes.length,
                                        sha256("mysql-resource"),
                                        Base64.getEncoder().encodeToString(resourceBytes))));
        CommitReceipt committed =
                inTransaction(
                        transactions,
                        () -> firstInstance.commit(storeTenant, sessionId, tokenA, genesis));
        CommitReceipt replayed =
                inTransaction(
                        transactions,
                        () -> secondInstance.commit(storeTenant, sessionId, tokenA, genesis));
        assertThat(replayed.journalRevision()).isEqualTo(committed.journalRevision());
        assertThat(replayed.transactionId()).isEqualTo(committed.transactionId());
        assertThat(replayed.replayed()).isTrue();
        assertThat(
                        inTransaction(
                                        transactions,
                                        () ->
                                                secondInstance.readResource(
                                                        storeTenant,
                                                        workspaceId,
                                                        sessionId,
                                                        "mysql-resource",
                                                        tokenA))
                                .bytes())
                .isEqualTo(resourceBytes);
        assertThatThrownBy(
                        () ->
                                inTransaction(
                                        transactions,
                                        () ->
                                                secondInstance.restore(
                                                        storeTenant.toUpperCase(
                                                                java.util.Locale.ROOT),
                                                        workspaceId,
                                                        sessionId,
                                                        tokenA)))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error ->
                                assertThat(error.getCode()).isEqualTo("managed_session_not_found"));
        assertThatThrownBy(
                        () ->
                                inTransaction(
                                        transactions,
                                        () ->
                                                secondInstance.readResource(
                                                        storeTenant,
                                                        workspaceId,
                                                        sessionId,
                                                        "MYSQL-RESOURCE",
                                                        tokenA)))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error ->
                                assertThat(error.getCode())
                                        .isEqualTo(
                                                ManagedSessionStoreModels
                                                        .ERROR_RESOURCE_NOT_FOUND));

        inTransaction(
                transactions,
                () ->
                        firstInstance.sealWriter(
                                storeTenant,
                                sessionId,
                                tokenA,
                                new SealWriterRequest(workspaceId, "writer-a", 1)));
        WriterGrant secondGrant =
                inTransaction(
                        transactions,
                        () ->
                                secondInstance.acquireWriter(
                                        storeTenant,
                                        sessionId,
                                        tokenB,
                                        new AcquireWriterRequest(
                                                workspaceId, "writer-b", 60_000L)));
        assertThat(secondGrant.writerGeneration()).isEqualTo(2);
        assertThat(
                        inTransaction(
                                        transactions,
                                        () ->
                                                firstInstance.commit(
                                                        storeTenant, sessionId, tokenA, genesis))
                                .replayed())
                .isTrue();

        String turnRecords =
                "{\"subtype\":\"managed_session_event_v1\"}\n"
                        + "{\"subtype\":"
                        + "\"managed_session_commit_v1\"}\n";
        CommitTransactionRequest staleCommit =
                new CommitTransactionRequest(
                        workspaceId,
                        "writer-a",
                        1,
                        1,
                        0,
                        "mysql-turn-transaction",
                        "turn.submit",
                        "mysql-turn-command",
                        sha256("turn-content"),
                        1,
                        1,
                        1,
                        "e".repeat(64),
                        null,
                        "c".repeat(64),
                        0,
                        null,
                        2,
                        Base64.getEncoder()
                                .encodeToString(turnRecords.getBytes(StandardCharsets.UTF_8)),
                        sha256(turnRecords),
                        List.of());
        assertThatThrownBy(
                        () ->
                                inTransaction(
                                        transactions,
                                        () ->
                                                firstInstance.commit(
                                                        storeTenant,
                                                        sessionId,
                                                        tokenA,
                                                        staleCommit)))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error ->
                                assertThat(error.getCode())
                                        .isEqualTo("managed_session_writer_conflict"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"LOCAL", "UTC", "+08:00", "Asia/Shanghai"})
    @Order(2)
    void shortWriterLeaseKeepsSubsecondDatabasePrecision(String connectionTimeZone)
            throws InterruptedException {
        DriverManagerDataSource dataSource = dataSource();
        String url = required("mysql.url");
        dataSource.setUrl(
                url
                        + (url.contains("?") ? "&" : "?")
                        + "connectionTimeZone="
                        + URLEncoder.encode(connectionTimeZone, StandardCharsets.UTF_8));
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        String tenant = "mysql-lease-precision";
        String session = "mysql-lease-precision-session";
        jdbc.update(
                "DELETE FROM ma_session_head" + " WHERE tenant_id = ? AND session_id = ?",
                tenant,
                session);

        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        boolean precisionWindowReached = false;
        while (System.nanoTime() < deadline) {
            Integer millis =
                    jdbc.queryForObject("SELECT (" + ManagedSchemaTime.SQL_NOW + ") % 1000", Integer.class);
            if (millis != null && millis >= 600 && millis <= 700) {
                precisionWindowReached = true;
                break;
            }
            Thread.sleep(5);
        }
        assertThat(precisionWindowReached).isTrue();

        TransactionTemplate transactions =
                new TransactionTemplate(new DataSourceTransactionManager(dataSource));
        JdbcManagedSessionStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        WriterGrant grant =
                inTransaction(
                        transactions,
                        () ->
                                store.acquireWriter(
                                        tenant,
                                        session,
                                        "cccccccccccccccccccccccccccccccc",
                                        new AcquireWriterRequest(
                                                "mysql-lease-workspace",
                                                "mysql-lease-writer",
                                                1_000L)));
        Long now =
                jdbc.queryForObject(
                        "SELECT UNIX_TIMESTAMP() * 1000"
                                + " + EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6)) DIV 1000",
                        Long.class);

        assertThat(now).isNotNull();
        assertThat(grant.leaseUntil() - now).isBetween(700L, 1_000L);
        // The sub-second precision is pinned by assertLeaseDeadline's exact
        // stored-vs-app deadline equality; a bare isPositive cannot detect
        // fraction truncation.
        assertLeaseDeadline(jdbc, tenant, session, grant);

        WriterGrant reacquired =
                inTransaction(
                        transactions,
                        () ->
                                store.acquireWriter(
                                        tenant,
                                        session,
                                        "cccccccccccccccccccccccccccccccc",
                                        new AcquireWriterRequest(
                                                "mysql-lease-workspace",
                                                "mysql-lease-writer",
                                                60_000L)));
        assertThat(reacquired.writerGeneration()).isEqualTo(1);
        assertThat(reacquired.replayed()).isTrue();
        assertLeaseDeadline(jdbc, tenant, session, reacquired);

        WriterGrant renewed =
                inTransaction(
                        transactions,
                        () ->
                                store.renewWriter(
                                        tenant,
                                        session,
                                        "cccccccccccccccccccccccccccccccc",
                                        new RenewWriterRequest(
                                                "mysql-lease-workspace",
                                                "mysql-lease-writer",
                                                1,
                                                90_000L)));
        assertLeaseDeadline(jdbc, tenant, session, renewed);

        jdbc.update(
                "UPDATE ma_session_head SET writer_lease_until = (" + ManagedSchemaTime.SQL_NOW + " + -1000) WHERE tenant_id = ? AND session_id = ?",
                tenant,
                session);
        WriterGrant takenOver =
                inTransaction(
                        transactions,
                        () ->
                                store.acquireWriter(
                                        tenant,
                                        session,
                                        "dddddddddddddddddddddddddddddddd",
                                        new AcquireWriterRequest(
                                                "mysql-lease-workspace",
                                                "mysql-replacement-writer",
                                                60_000L)));
        assertThat(takenOver.writerGeneration()).isEqualTo(2);
        assertLeaseDeadline(jdbc, tenant, session, takenOver);

        inTransaction(
                transactions,
                () ->
                        store.sealWriter(
                                tenant,
                                session,
                                "dddddddddddddddddddddddddddddddd",
                                new SealWriterRequest(
                                        "mysql-lease-workspace", "mysql-replacement-writer", 2)));
        WriterGrant afterSeal =
                inTransaction(
                        transactions,
                        () ->
                                store.acquireWriter(
                                        tenant,
                                        session,
                                        "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
                                        new AcquireWriterRequest(
                                                "mysql-lease-workspace",
                                                "mysql-post-seal-writer",
                                                1_000L)));
        assertThat(afterSeal.writerGeneration()).isEqualTo(3);
        assertLeaseDeadline(jdbc, tenant, session, afterSeal);
    }

    private static void assertLeaseDeadline(
            JdbcTemplate jdbc, String tenant, String session, WriterGrant grant) {
        Long persisted =
                jdbc.queryForObject(
                        "SELECT writer_lease_until FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                        Long.class,
                        tenant,
                        session);
        assertThat(persisted).isNotNull();
        assertThat(persisted).isEqualTo(grant.leaseUntil());
    }

    @Test
    @Order(3)
    void independentProcessesRecoverACommittedSessionAfterOwnerLoss() throws Exception {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        cleanupProcessFixture(jdbc);

        Process crashed = startStoreProcess("commit-and-crash");
        assertProcess(crashed, 23, null);
        awaitLeaseExpiry(jdbc);
        assertProcess(startStoreProcess("takeover"), 0, "D1_PROCESS_TAKEOVER_OK");
        assertProcess(startStoreProcess("replay"), 0, "D1_PROCESS_REPLAY_OK");
        assertProcess(startStoreProcess("stale-write"), 0, "D1_PROCESS_STALE_WRITER_OK");
        assertProcess(startStoreProcess("restore"), 0, "D1_PROCESS_RESTORE_OK");

        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM"
                                        + " ma_session_journal_tx"
                                        + " WHERE tenant_id = ? AND session_id = ?",
                                Integer.class,
                                ManagedSessionStoreProcessFixtureMain.TENANT,
                                ManagedSessionStoreProcessFixtureMain.SESSION))
                .isEqualTo(1);
    }

    @Test
    @Order(4)
    void isolatesTenantsThatDifferOnlyByCase() {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        // Per-run tenant ids keep reruns on a shared database isolated with
        // no cleanup; the pair differs only by case, the property under
        // test (tenant_id is utf8mb4_bin).
        String lowerTenant = "case-" + UUID.randomUUID().toString().substring(0, 8);
        String upperTenant = lowerTenant.toUpperCase(java.util.Locale.ROOT);
        ManagedAgentStore store =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc,
                        new ObjectMapper(),
                        Clock.systemUTC(),
                        ignored -> {},
                        new JdbcManagedWorkspaceRegistry(jdbc),
                        new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        Admission lower =
                store.insertSessionCommand(
                        lowerTenant,
                        "CREATE_SESSION",
                        "case-key",
                        "case-digest",
                        "qwen-code",
                        null,
                        null,
                        List.of(),
                        null);
        Admission upper =
                store.insertSessionCommand(
                        upperTenant,
                        "CREATE_SESSION",
                        "case-key",
                        "case-digest",
                        "qwen-code",
                        null,
                        null,
                        List.of(),
                        null);

        assertThat(upper.sessionId()).isNotEqualTo(lower.sessionId());
        assertThat(store.findSession(upperTenant, lower.sessionId())).isEmpty();
        assertThat(store.findSession(lowerTenant, upper.sessionId())).isEmpty();
        assertThat(store.listSessions(upperTenant, null, null, null, 10).sessions())
                .extracting(session -> session.sessionId())
                .containsExactly(upper.sessionId());
    }

    @Test
    @Order(5)
    void replaysOriginalWorkspaceBindingAcrossJvmAfterDefaultChanges() throws Exception {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        ManagedAgentStore store =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc,
                        new ObjectMapper(),
                        Clock.systemUTC(),
                        ignored -> {},
                        new JdbcManagedWorkspaceRegistry(jdbc),
                        new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String tenant = UUID.randomUUID().toString();
        try {
            for (String id : List.of("workspace-a", "workspace-b")) {
                jdbc.update(
                        "INSERT INTO ma_workspace"
                                + " (tenant_id, workspace_id,"
                                + " workspace_generation, storage_id,"
                                + " display_name, config_ref, policy_ref,"
                                + " state) VALUES (?, ?, 3, ?, ?, ?, ?,"
                                + " 'ACTIVE')",
                        tenant,
                        id,
                        "storage-a",
                        id,
                        "config-a",
                        "policy-a");
                jdbc.update(
                        "INSERT INTO ma_workspace_access"
                                + " (tenant_id, workspace_id, actor_id,"
                                + " role)"
                                + " VALUES (?, ?, ?, 'OPERATOR')",
                        tenant,
                        id,
                        "actor-a".getBytes(StandardCharsets.UTF_8));
            }
            jdbc.update(
                    "UPDATE ma_workspace SET is_default = TRUE WHERE tenant_id = ? AND workspace_id"
                        + " = ?",
                    tenant,
                    "workspace-a");
            assertProcess(startWorkspaceProcess("create-and-exit", tenant, null), 23, null);
            String sessionId =
                    jdbc.queryForObject(
                            "SELECT session_id FROM ma_request_receipt WHERE tenant_id = ? AND"
                                + " actor_id = ? AND namespace = 'SESSION_CREATE_ACTOR' AND"
                                + " idempotency_key = ?",
                            String.class,
                            tenant,
                            "actor-a".getBytes(StandardCharsets.UTF_8),
                            "workspace-create");
            var original = store.requireSession(tenant, sessionId).workspace();
            inTransaction(
                    new TransactionTemplate(new DataSourceTransactionManager(dataSource)),
                    () -> {
                        jdbc.update(
                                "UPDATE ma_workspace SET is_default = FALSE WHERE tenant_id = ? AND"
                                    + " is_default = TRUE",
                                tenant);
                        jdbc.update(
                                "UPDATE ma_workspace SET is_default = TRUE WHERE tenant_id = ? AND"
                                    + " workspace_id = ?",
                                tenant,
                                "workspace-b");
                        return null;
                    });
            jdbc.update(
                    "UPDATE ma_workspace SET"
                            + " workspace_generation = 4, state = 'DRAINING'"
                            + " WHERE tenant_id = ? AND workspace_id = ?",
                    tenant,
                    "workspace-a");
            assertProcess(
                    startWorkspaceProcess("replay", tenant, sessionId), 0, "W0_PROCESS_REPLAY_OK");
            assertThat(store.requireSession(tenant, sessionId).workspace()).isEqualTo(original);
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT COUNT(*) FROM" + " ma_session WHERE tenant_id = ?",
                                    Integer.class,
                                    tenant))
                    .isEqualTo(1);
        } finally {
            // The isolated test database is dropped after the test.
        }
    }

    @Test
    @Order(6)
    void workspaceActorAndCommandKeysStayCaseSensitiveOnMySql() {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        JdbcManagedWorkspaceRegistry registry = new JdbcManagedWorkspaceRegistry(jdbc);
        ManagedAgentStore store =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc,
                        new ObjectMapper(),
                        Clock.systemUTC(),
                        ignored -> {},
                        registry,
                        new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transactions =
                new TransactionTemplate(new DataSourceTransactionManager(dataSource));
        String tenant = UUID.randomUUID().toString();
        String workspace = "Workspace-A";
        String actor = "Actor-A";
        String digest = "sha256:" + "c".repeat(64);
        try {
            jdbc.update(
                    "INSERT INTO ma_workspace"
                            + " (tenant_id, workspace_id,"
                            + " workspace_generation, storage_id,"
                            + " display_name, config_ref, policy_ref,"
                            + " state) VALUES (?, 'Workspace-0', 1,"
                            + " 'storage-hidden', 'Hidden', 'config-hidden',"
                            + " 'policy-hidden', 'ACTIVE')",
                    tenant);
            jdbc.update(
                    "INSERT INTO ma_workspace"
                            + " (tenant_id, workspace_id,"
                            + " workspace_generation, storage_id,"
                            + " display_name, config_ref, policy_ref,"
                            + " state) VALUES (?, ?, 1, 'storage-a',"
                            + " 'Workspace A', 'config-a', 'policy-a',"
                            + " 'ACTIVE')",
                    tenant,
                    workspace);
            jdbc.update(
                    "INSERT INTO ma_workspace_access"
                            + " (tenant_id, workspace_id, actor_id,"
                            + " role)"
                            + " VALUES (?, ?, ?, 'OPERATOR')",
                    tenant,
                    workspace,
                    actor.getBytes(StandardCharsets.UTF_8));
            jdbc.update(
                    "INSERT INTO ma_workspace_access"
                            + " (tenant_id, workspace_id, actor_id,"
                            + " role)"
                            + " VALUES (?, 'Workspace-0', ?, 'OPERATOR')",
                    tenant,
                    "other".getBytes(StandardCharsets.UTF_8));
            Admission created =
                    transactions.execute(
                            status ->
                                    store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                                            .tenantId(tenant)
                                            .actorId(actor)
                                            .idempotencyKey("Create-Workspace")
                                            .requestDigest(digest)
                                            .agentId("qwen-code")
                                            .selection(new com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection(workspace, "."))
                                            .build()));
            assertThat(registry.canRead(tenant, actor, workspace)).isTrue();
            assertThat(registry.canRead(tenant, "actor-a", workspace)).isFalse();
            assertThat(registry.canRead(tenant, actor, "workspace-a")).isFalse();
            assertThat(registry.listReadable(tenant, actor, null, 1))
                    .extracting(JdbcManagedWorkspaceRegistry.WorkspaceSummary::workspaceId)
                    .containsExactly(workspace);
            assertThat(registry.listReadable(tenant, "actor-a", null, 1)).isEmpty();
            assertThat(registry.listReadable(tenant.toUpperCase(), actor, null, 1)).isEmpty();
            assertThat(registry.findReadable(tenant, actor, "workspace-a")).isNull();
            assertThat(registry.canRead(tenant.toUpperCase(), actor, workspace)).isFalse();
            assertThat(store.listSessions(tenant, "actor-a", null, null, 10).sessions()).isEmpty();
            assertThatThrownBy(
                            () ->
                                    transactions.execute(
                                            status ->
                                                    store.replayWorkspaceSessionCommand(
                                                            tenant,
                                                            "actor-a",
                                                            "Create-Workspace",
                                                            digest)))
                    .isInstanceOfSatisfying(
                            ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
            assertThatThrownBy(
                            () ->
                                    transactions.execute(
                                            status ->
                                                    store.replayWorkspaceSessionCommand(
                                                            tenant,
                                                            actor,
                                                            "create-workspace",
                                                            digest)))
                    .isInstanceOfSatisfying(
                            ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
            assertThat(
                            transactions
                                    .execute(
                                            status ->
                                                    store.replayWorkspaceSessionCommand(
                                                            tenant,
                                                            actor,
                                                            "Create-Workspace",
                                                            digest))
                                    .sessionId())
                    .isEqualTo(created.sessionId());
        } finally {
            // The isolated test database is dropped after the test.
        }
    }

    @Test
    @Order(7)
    void runtimeBrokerRepositoriesKeepTheirContractOnFlywaySchema() throws Exception {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        // The contract derives tenants up to prefix + 28 chars
        // ("-recovery-history-ids-tenant"), which must fit the raw
        // VARCHAR(36) tenant column, so the prefix stays at 8 characters.
        JdbcRepositoryContract.verify(dataSource,
                "f-" + UUID.randomUUID().toString().replace("-", "").substring(0, 6));
    }

    @Test
    @Order(8)
    void projectsStageHRecordsAndRollsBackARefusedOne() throws Exception {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        TransactionTemplate transactions =
                new TransactionTemplate(new DataSourceTransactionManager(dataSource));
        String tenant = "mysql-extension";
        String session = "mysql-extension-" + UUID.randomUUID();
        ExtensionRecordJournal journal =
                inTransaction(
                        transactions,
                        () ->
                                new ExtensionRecordJournal(
                                                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc),
                                                tenant,
                                                "mysql-extension-workspace",
                                                session)
                                        .open());
        JsonNode fixtures = ManagedExtensionProjectionContractTest.fixtures();
        JsonNode chain = fixtures.required("monitorChainCases").get(0).required("revisions");
        for (int index = 0; index < chain.size() - 1; index++) {
            JsonNode revision = chain.get(index);
            String commandId = "monitor-" + index;
            inTransaction(
                    transactions,
                    () ->
                            journal.commitMonitor(
                                    commandId,
                                    revision.required("monitorRun"),
                                    revision.required("occurredAt").longValue()));
        }
        JdbcManagedExtensionRecordStore records = new JdbcManagedExtensionRecordStore(jdbc, null);
        TaskProjection before =
                records.listTasks(tenant, session, null, null, 10).tasks().get(0).projection();

        assertThat(before)
                .isEqualTo(
                        ManagedExtensionProjectionContractTest.view(
                                chain.get(chain.size() - 2).required("view")));

        // A body no revision committed, so its resource and its reference
        // are new rows that only a rollback removes.
        JsonNode refused =
                ((ObjectNode) chain.get(chain.size() - 2).required("monitorRun").deepCopy())
                        .put("maxEvents", 50);
        String refusedResource =
                ExtensionRecordJournal.resourceId(ExtensionRecordJournal.bytes(refused));
        int references = count(jdbc, "ma_resource_ref", tenant, session);
        assertThatThrownBy(
                        () ->
                                inTransaction(
                                        transactions,
                                        () -> journal.commitMonitor("refused", refused, 99_000)))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error ->
                                assertThat(error.getCode())
                                        .isEqualTo(JdbcManagedExtensionRecordStore.ERROR_REJECTED));
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM"
                                        + " ma_resource WHERE tenant_id = ?"
                                        + " AND session_id = ? AND resource_id = ?",
                                Integer.class,
                                tenant,
                                session,
                                refusedResource))
                .isZero();
        assertThat(count(jdbc, "ma_resource_ref", tenant, session)).isEqualTo(references);
        // No command row survives the refusal: the same operation and
        // command id commit a new body as new, not as a replay of the
        // refused call; the rollback of its resource rows is pinned by the
        // counts above.
        JsonNode retry =
                ((ObjectNode) chain.get(0).required("monitorRun").deepCopy())
                        .put("monitorId", "monitor-retry");
        CommitReceipt resent =
                inTransaction(transactions, () -> journal.commitMonitor("refused", retry, 99_000));
        assertThat(resent.replayed()).isFalse();
        String retryTask =
                ManagedExtensionProjection.taskId(
                        ManagedExtensionProjection.recordKey(
                                session, "monitor_run", "monitor-retry"));
        List<TaskRow> tasks = records.listTasks(tenant, session, null, null, 10).tasks();
        assertThat(tasks).hasSize(2);
        assertThat(tasks.get(0).taskId()).isEqualTo(retryTask);
        assertThat(records.findTask(tenant, session, retryTask)).isPresent();

        // A first revision checks its opening command through an index, not
        // by reading every record of its Session. The plan is asked of a
        // Session with enough records for the choice to matter.
        jdbc.batchUpdate(
                "INSERT INTO ma_session_record"
                        + " (tenant_id,"
                        + " workspace_id, session_id, domain, record_id,"
                        + " operation_id, revision, record_resource_id,"
                        + " task_kind, task_state, gmt_create) VALUES ("
                        + " ?, ?, ?, 'monitor_run', ?, ?, 1, ?, 'monitor',"
                        + " 'pending', ?)",
                IntStream.range(0, 500)
                        .mapToObj(
                                index ->
                                        new Object[] {
                                            tenant,
                                            "mysql-extension-workspace",
                                            "explain",
                                            "monitor-" + index,
                                            "command-" + index,
                                            "resource-" + index,
                                            1_000L + index
                                        })
                        .toList());
        jdbc.queryForList("ANALYZE TABLE" + " ma_session_record");
        assertThat(
                        jdbc.queryForList(
                                "EXPLAIN " + JdbcManagedExtensionRecordStore.OPENING_COMMAND_QUERY,
                                tenant,
                                "explain",
                                "command-7"))
                .extracting(row -> row.get("key"))
                .containsExactly("idx_ma_record_operation");
    }

    @Test
    @Order(9)
    void journalsNothingAfterTheSessionIsDeleted() throws Exception {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        ManagedAgentStore agents =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc,
                        new ObjectMapper(),
                        Clock.systemUTC(),
                        ignored -> {},
                        new JdbcManagedWorkspaceRegistry(jdbc),
                        new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transactions =
                new TransactionTemplate(new DataSourceTransactionManager(dataSource));
        String tenant = "mysql-journal-deleted";
        String session =
                agents.insertSessionCommand(
                                tenant,
                                "CREATE_SESSION",
                                "delete-journal-founder",
                                "digest-deleted-journal",
                                "qwen-code",
                                null,
                                null,
                                List.of(),
                                null)
                        .sessionId();
        ExtensionRecordJournal journal =
                inTransaction(
                        transactions,
                        () ->
                                new ExtensionRecordJournal(
                                                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc),
                                                tenant,
                                                "mysql-journal-workspace",
                                                session)
                                        .open());
        JsonNode chain =
                ManagedExtensionProjectionContractTest.fixtures()
                        .required("monitorChainCases")
                        .get(0)
                        .required("revisions");
        inTransaction(
                transactions,
                () ->
                        journal.commitMonitor(
                                "deleted-0",
                                chain.get(0).required("monitorRun"),
                                chain.get(0).required("occurredAt").longValue()));
        assertThat(count(jdbc, "ma_public_event", tenant, session)).isEqualTo(1);
        // Begin the delete mid-life: it stays pending while this journal's
        // writer holds the Session, so the Session is DELETING when the next
        // revision lands.
        OperationRecord deletion =
                agents.beginOperation(
                                tenant,
                                session,
                                OperationKind.DELETE,
                                "sha256:" + "d".repeat(64),
                                "delete",
                                "digest-delete")
                        .operation();
        assertThat(
                        jdbc.queryForObject(
                                "SELECT status FROM"
                                        + " ma_session WHERE tenant_id = ?"
                                        + " AND session_id = ?",
                                String.class,
                                tenant,
                                session))
                .isEqualTo("DELETING");
        inTransaction(
                transactions,
                () ->
                        journal.commitMonitor(
                                "deleted-1",
                                chain.get(1).required("monitorRun"),
                                chain.get(1).required("occurredAt").longValue()));
        // The record committed, but the journal above sees no second row —
        // the guard reads the latest committed status and a deleting Session
        // journals no further.
        assertThat(count(jdbc, "ma_public_event", tenant, session)).isEqualTo(1);
        // Same record key: one row, second revision landed on it.
        assertThat(
                        jdbc.queryForObject(
                                "SELECT revision FROM"
                                        + " ma_session_record WHERE"
                                        + " tenant_id = ? AND session_id = ?",
                                Long.class,
                                tenant,
                                session))
                .isEqualTo(2L);
        OperationRecord operation =
                inTransaction(
                                transactions,
                                () ->
                                        agents.claimOperation(
                                                tenant,
                                                session,
                                                deletion.operationId(),
                                                "worker",
                                                Duration.ofMinutes(1)))
                        .orElseThrow();
        assertThatThrownBy(
                        () ->
                                inTransaction(
                                        transactions,
                                        () ->
                                                agents.completeOperation(
                                                        tenant,
                                                        session,
                                                        operation.operationId(),
                                                        "worker",
                                                        operation.claimGeneration(),
                                                        true)))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error ->
                                assertThat(error.getCode())
                                        .isEqualTo("managed_session_writer_active"));
        assertThat(jdbc.queryForObject("SELECT retired_at FROM ma_session WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isNull();
        long generation =
                jdbc.queryForObject(
                        "SELECT writer_generation FROM"
                                + " ma_session_head WHERE tenant_id = ? AND"
                                + " session_id = ?",
                        Long.class,
                        tenant,
                        session);
        inTransaction(
                transactions,
                () ->
                        com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc)
                                .sealWriter(
                                        tenant,
                                        session,
                                        "extension-writer-token-0123456789",
                                        new SealWriterRequest(
                                                "mysql-journal-workspace",
                                                "writer-extension",
                                                generation)));
        assertThat(
                        inTransaction(
                                transactions,
                                () ->
                                        agents.completeOperation(
                                                tenant,
                                                session,
                                                operation.operationId(),
                                                "worker",
                                                operation.claimGeneration(),
                                                true)))
                .isTrue();
        assertThat(
                        jdbc.queryForObject(
                                "SELECT state FROM"
                                        + " ma_session_head WHERE tenant_id = ? AND"
                                        + " session_id = ?",
                                String.class,
                                tenant,
                                session))
                .isEqualTo("DELETED");
        assertThat(count(jdbc, "ma_session_record", tenant, session)).isEqualTo(1);
        List<String> events =
                jdbc.queryForList(
                        "SELECT event_type FROM"
                                + " ma_public_event WHERE tenant_id = ? AND"
                                + " session_id = ? ORDER BY sequence_id",
                        String.class,
                        tenant,
                        session);
        assertThat(events).endsWith("session.deleted").doesNotContain("task.updated");
    }

    @Test
    @Order(9)
    void serializesDeletionBehindTheRecordCommit() throws Exception {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        ManagedAgentStore agents =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc,
                        new ObjectMapper(),
                        Clock.systemUTC(),
                        ignored -> {},
                        new JdbcManagedWorkspaceRegistry(jdbc),
                        new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transactions =
                new TransactionTemplate(new DataSourceTransactionManager(dataSource));
        String tenant = "mysql-journal-mid-commit";
        String session =
                agents.insertSessionCommand(
                                tenant,
                                "CREATE_SESSION",
                                "mid-commit-founder",
                                "digest-mid-commit",
                                "qwen-code",
                                null,
                                null,
                                List.of(),
                                null)
                        .sessionId();
        ExtensionRecordJournal journal =
                inTransaction(
                        transactions,
                        () ->
                                new ExtensionRecordJournal(
                                                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc),
                                                tenant,
                                                "mysql-journal-workspace",
                                                session)
                                        .open());
        JsonNode chain =
                ManagedExtensionProjectionContractTest.fixtures()
                        .required("monitorChainCases")
                        .get(0)
                        .required("revisions");
        inTransaction(
                transactions,
                () ->
                        journal.commitMonitor(
                                "mid-0",
                                chain.get(0).required("monitorRun"),
                                chain.get(0).required("occurredAt").longValue()));
        assertThat(count(jdbc, "ma_public_event", tenant, session)).isEqualTo(1);
        // A second connection holds the record row, so the next commit
        // blocks at its UPDATE while retaining the Session row it locked
        // first, which deletion admission also needs.
        try (java.sql.Connection holder = dataSource.getConnection()) {
            holder.setAutoCommit(false);
            try (var lock =
                    holder.prepareStatement(
                            "SELECT record_id FROM"
                                    + " ma_session_record WHERE"
                                    + " tenant_id = ? AND session_id = ? FOR UPDATE")) {
                lock.setString(1, tenant);
                lock.setString(2, session);
                lock.executeQuery().close();
            }
            CompletableFuture<Object> commit =
                    CompletableFuture.supplyAsync(
                            () ->
                                    inTransaction(
                                            transactions,
                                            () ->
                                                    journal.commitMonitor(
                                                            "mid-1",
                                                            chain.get(1).required("monitorRun"),
                                                            chain.get(1)
                                                                    .required("occurredAt")
                                                                    .longValue())));
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
            // Proof that the record commit is actually blocked behind the
            // held row: the blocked statement is the only running statement
            // on this table (the schema belongs to this test), and it ages.
            // Lock-introspection tables are not portable here — MariaDB
            // keeps information_schema.innodb_lock_waits empty in this
            // exact condition while SHOW ENGINE INNODB STATUS shows the
            // wait — so the poll reads the process list instead.
            String blocked =
                    "SELECT COUNT(*) FROM"
                            + " information_schema.PROCESSLIST WHERE DB = DATABASE()"
                            + " AND COMMAND = 'Query' AND TIME >= 1 AND INFO LIKE"
                            + " 'UPDATE ma_session_record%'";
            while (jdbc.queryForObject(blocked, Integer.class) == 0) {
                assertThat(commit)
                        .as("the record commit must wait on the" + " held row, not finish")
                        .isNotDone();
                assertThat(System.nanoTime()).isLessThan(deadline);
                Thread.sleep(50);
            }
            CompletableFuture<Object> deletion =
                    CompletableFuture.supplyAsync(
                            () ->
                                    inTransaction(
                                            transactions,
                                            () ->
                                                    agents.beginOperation(
                                                            tenant,
                                                            session,
                                                            OperationKind.DELETE,
                                                            "sha256:" + "e".repeat(64),
                                                            "delete-mid",
                                                            "digest-mid")));
            String admissionBlocked =
                    "SELECT COUNT(*) FROM"
                            + " information_schema.PROCESSLIST WHERE DB = DATABASE()"
                            + " AND COMMAND = 'Query' AND TIME >= 1 AND INFO LIKE"
                            + " 'SELECT%FROM ma_session WHERE ma_session.session_kind%FOR UPDATE'";
            while (jdbc.queryForObject(admissionBlocked, Integer.class) == 0) {
                assertThat(deletion)
                        .as(
                                "deletion admission must wait for"
                                        + " the record commit's Session row")
                        .isNotDone();
                assertThat(commit).isNotDone();
                assertThat(System.nanoTime()).isLessThan(deadline);
                Thread.sleep(50);
            }
            assertThat(deletion).isNotDone();
            holder.commit();
            commit.get(30, TimeUnit.SECONDS);
            deletion.get(30, TimeUnit.SECONDS);
        }
        assertThat(
                        jdbc.queryForObject(
                                "SELECT revision FROM"
                                        + " ma_session_record WHERE"
                                        + " tenant_id = ? AND session_id = ?",
                                Long.class,
                                tenant,
                                session))
                .isEqualTo(2L);
        assertThat(count(jdbc, "ma_public_event", tenant, session)).isEqualTo(2);
        assertThat(agents.requireSession(tenant, session).status()).isEqualTo("DELETING");
    }

    @Test
    @Order(10)
    void admitsClaimsAndCompletesSessionOperationsOnMySql() throws InterruptedException {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        ManagedAgentStore store =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc,
                        new ObjectMapper(),
                        Clock.systemUTC(),
                        ignored -> {},
                        new JdbcManagedWorkspaceRegistry(jdbc),
                        new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        TransactionTemplate transactions =
                new TransactionTemplate(new DataSourceTransactionManager(dataSource));
        String tenant = UUID.randomUUID().toString();
        String sessionId =
                store.insertSessionCommand(
                                tenant,
                                "CREATE_SESSION",
                                "create",
                                "digest-create",
                                "qwen-code",
                                null,
                                null,
                                List.of(),
                                null)
                        .sessionId();
        String actor = "sha256:" + "a".repeat(64);
        OperationRecord close =
                inTransaction(
                                transactions,
                                () ->
                                        store.beginOperation(
                                                tenant,
                                                sessionId,
                                                OperationKind.CLOSE,
                                                actor,
                                                "Key",
                                                "digest-close"))
                        .operation();
        assertThat(
                        inTransaction(
                                transactions,
                                () ->
                                        store.beginOperation(
                                                tenant,
                                                sessionId,
                                                OperationKind.CLOSE,
                                                actor,
                                                "Key",
                                                "digest-close")))
                .satisfies(
                        replay -> {
                            assertThat(replay.replayed()).isTrue();
                            assertThat(replay.operation().operationId())
                                    .isEqualTo(close.operationId());
                        });
        // Keys stay case-sensitive, and another actor's key is another
        // request; both meet the open close.
        for (String[] request :
                List.of(
                        new String[] {actor, "key"},
                        new String[] {"sha256:" + "b".repeat(64), "Key"})) {
            assertThatThrownBy(
                            () ->
                                    inTransaction(
                                            transactions,
                                            () ->
                                                    store.beginOperation(
                                                            tenant,
                                                            sessionId,
                                                            OperationKind.CLOSE,
                                                            request[0],
                                                            request[1],
                                                            "digest-close")))
                    .isInstanceOfSatisfying(
                            ManagedAgentException.class,
                            error ->
                                    assertThat(error.getCode())
                                            .isEqualTo("session_operation_active"));
        }
        assertThat(store.findDeliverableOperations(Long.MAX_VALUE, 1000))
                .extracting(target -> target.operationId())
                .contains(close.operationId());
        OperationRecord claimed =
                inTransaction(
                                transactions,
                                () ->
                                        store.claimOperation(
                                                tenant,
                                                sessionId,
                                                close.operationId(),
                                                "worker-a",
                                                Duration.ofMinutes(1)))
                        .orElseThrow();
        assertThat(
                        inTransaction(
                                transactions,
                                () ->
                                        store.claimOperation(
                                                tenant,
                                                sessionId,
                                                close.operationId(),
                                                "worker-b",
                                                Duration.ofMinutes(1))))
                .isEmpty();
        assertThat(
                        inTransaction(
                                transactions,
                                () ->
                                        store.completeOperation(
                                                tenant,
                                                sessionId,
                                                close.operationId(),
                                                "worker-b",
                                                claimed.claimGeneration(),
                                                true)))
                .isFalse();
        assertThat(
                        inTransaction(
                                transactions,
                                () ->
                                        store.completeOperation(
                                                tenant,
                                                sessionId,
                                                close.operationId(),
                                                "worker-a",
                                                claimed.claimGeneration(),
                                                true)))
                .isTrue();
        assertThat(store.requireSession(tenant, sessionId).status()).isEqualTo("CLOSED");
        assertThat(store.findOperation(tenant, sessionId, close.operationId()))
                .get()
                .satisfies(
                        completed -> {
                            assertThat(completed.state()).isEqualTo("COMPLETED");
                            assertThat(completed.admissionStage()).isEqualTo("HARNESS_CONFIRMED");
                            assertThat(completed.receiptId()).startsWith("rcpt_");
                        });
        assertThat(
                        inTransaction(
                                        transactions,
                                        () ->
                                                store.beginOperation(
                                                        tenant,
                                                        sessionId,
                                                        OperationKind.ARCHIVE,
                                                        actor,
                                                        "Key",
                                                        "digest-archive"))
                                .operation()
                                .state())
                .isEqualTo("COMPLETED");
        assertThat(store.findEvents(tenant, sessionId, 0, 100))
                .extracting(event -> event.type())
                .containsExactly(
                        "session.created",
                        "session.close.requested",
                        "session.closed",
                        "session.archived");

        JdbcManagedSessionStore journals = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String token = "mysql-lifecycle-writer-token-00000000";
        assertThatThrownBy(() -> inTransaction(transactions,
                () -> journals.acquireWriter(tenant, sessionId, token,
                        new AcquireWriterRequest("workspace", "writer", 60_000L))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("managed_session_not_writable"));
        String leaseSessionId = store.insertSessionCommand(
                tenant, "CREATE_SESSION", "lease-session", "digest-lease-session",
                "qwen-code", null, null, List.of(), null).sessionId();
        // A writer holds the journal until it is sealed or database time
        // passes its lease; the lifecycle worker waits for that.
        long generation =
                inTransaction(
                                transactions,
                                () ->
                                        journals.acquireWriter(
                                                tenant,
                                                leaseSessionId,
                                                token,
                                                new AcquireWriterRequest(
                                                        "workspace", "writer", 60_000L)))
                        .writerGeneration();
        assertThat(journals.hasLiveWriter(tenant, leaseSessionId)).isTrue();
        inTransaction(
                transactions,
                () ->
                        journals.sealWriter(
                                tenant,
                                leaseSessionId,
                                token,
                                new SealWriterRequest("workspace", "writer", generation)));
        assertThat(journals.hasLiveWriter(tenant, leaseSessionId)).isFalse();
        inTransaction(
                transactions,
                () ->
                        journals.acquireWriter(
                                tenant,
                                leaseSessionId,
                                token,
                                new AcquireWriterRequest("workspace", "writer", 1_000L)));
        assertThat(journals.hasLiveWriter(tenant, leaseSessionId)).isTrue();
        Thread.sleep(1_500);
        assertThat(journals.hasLiveWriter(tenant, leaseSessionId)).isFalse();
    }

    @Test
    @Order(11)
    void pagesTurnsNewestFirstOnMySql() {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        ManagedAgentStore store =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc,
                        new ObjectMapper(),
                        Clock.systemUTC(),
                        ignored -> {},
                        new JdbcManagedWorkspaceRegistry(jdbc),
                        new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String tenant = UUID.randomUUID().toString();
        String sessionId =
                store.insertSessionCommand(
                                tenant,
                                "CREATE_SESSION",
                                "create",
                                "digest-create",
                                "qwen-code",
                                null,
                                null,
                                List.of(),
                                null)
                        .sessionId();
        // Turn IDs that differ only by case compare by their bytes, as the
        // binary collation stores them. The oldest Turn has the largest ID.
        for (String[] turn :
                List.of(
                        new String[] {"turn_z", "500"},
                        new String[] {"turn_a", "1000"},
                        new String[] {"turn_B", "5000"},
                        new String[] {"turn_b", "5000"},
                        new String[] {"turn_c", "9000"})) {
            jdbc.update(
                    "INSERT INTO ma_turn (tenant_id,"
                            + " session_id, turn_id, prompt_id, input_json,"
                            + " payload_digest, status, gmt_create,"
                            + " gmt_modified, completed_at) VALUES (?, ?, ?, ?,"
                            + " 'not json', 'digest', 'COMPLETED', ?, ?, ?)",
                    tenant,
                    sessionId,
                    turn[0],
                    UUID.randomUUID().toString(),
                    Long.parseLong(turn[1]),
                    Long.parseLong(turn[1]),
                    Long.parseLong(turn[1]) + 1);
        }

        List<String> order = new ArrayList<>();
        TurnPage page = store.listTurns(tenant, sessionId, null, null, 2);
        while (true) {
            page.turns().forEach(turn -> order.add(turn.turnId()));
            if (!page.hasMore()) {
                break;
            }
            TurnSummary last = page.turns().getLast();
            page = store.listTurns(tenant, sessionId, last.createdAt(), last.turnId(), 2);
        }
        assertThat(order).containsExactly("turn_c", "turn_b", "turn_B", "turn_a", "turn_z");
        assertThat(store.findTurnSummary(tenant, sessionId, "turn_B"))
                .get()
                .extracting(TurnSummary::createdAt, TurnSummary::completedAt)
                .containsExactly(5000L, 5001L);
        assertThat(store.findTurnSummary(tenant, sessionId, "TURN_B")).isEmpty();
        // utf8mb4_bin is PAD SPACE, so raw SQL folds the trailing-space
        // variant to turn_B; the API's Java identity check still rejects it.
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM"
                                        + " ma_turn WHERE tenant_id = ? AND"
                                        + " session_id = ? AND turn_id = 'turn_B  '",
                                Integer.class,
                                tenant,
                                sessionId))
                .isEqualTo(1);
        assertThat(store.findTurnSummary(tenant, sessionId, "turn_B  ")).isEmpty();
        assertThat(store.listTurns(tenant.toUpperCase(), sessionId, null, null, 10).turns())
                .isEmpty();
    }

    @Test
    @Order(12)
    void firstWriterAcquisitionsForDifferentTenantsDoNotDeadlock() throws Exception {
        var source = dataSource();
        var admin = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        String schema = "first_writer_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        var isolated =
                new DriverManagerDataSource(
                        source.getUrl().replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema),
                        required("mysql.user"),
                        System.getProperty("mysql.password", ""));
        try {
            Flyway.configure().dataSource(isolated).locations("classpath:db/managed-schema").load().migrate();
            var ready = new java.util.concurrent.CountDownLatch(2);
            var release = new java.util.concurrent.CountDownLatch(1);
            var jdbc =
                    new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(isolated) {
                        @Override
                        public int update(String sql, Object... arguments) {
                            if (sql.startsWith("INSERT IGNORE INTO ma_session_head")) {
                                ready.countDown();
                                try {
                                    assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
                                } catch (InterruptedException error) {
                                    throw new IllegalStateException(error);
                                }
                            }
                            return super.update(sql, arguments);
                        }
                    };
            var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
            var tx = new TransactionTemplate(new DataSourceTransactionManager(isolated));
            tx.setIsolationLevel(
                    org.springframework.transaction.TransactionDefinition
                            .ISOLATION_REPEATABLE_READ);
            tx.setTimeout(10);
            try (var workers = java.util.concurrent.Executors.newFixedThreadPool(2)) {
                var first =
                        workers.submit(
                                () ->
                                        tx.execute(
                                                status ->
                                                        store.acquireWriter(
                                                                "first-tenant-a",
                                                                "session-a",
                                                                "a".repeat(32),
                                                                new AcquireWriterRequest(
                                                                        "workspace",
                                                                        "writer-a",
                                                                        60000L))));
                var second =
                        workers.submit(
                                () ->
                                        tx.execute(
                                                status ->
                                                        store.acquireWriter(
                                                                "first-tenant-b",
                                                                "session-b",
                                                                "b".repeat(32),
                                                                new AcquireWriterRequest(
                                                                        "workspace",
                                                                        "writer-b",
                                                                        60000L))));
                try {
                    assertThat(ready.await(10, TimeUnit.SECONDS)).isTrue();
                } finally {
                    release.countDown();
                }
                assertThat(first.get(10, TimeUnit.SECONDS).writerGeneration()).isEqualTo(1);
                assertThat(second.get(10, TimeUnit.SECONDS).writerGeneration()).isEqualTo(1);
            } finally {
                release.countDown();
            }
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head", Long.class))
                    .isEqualTo(2);
        } finally {
            admin.execute("DROP DATABASE " + schema);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"UTC", "Asia/Tokyo"})
    @Order(12)
    void retentionClockAndWriterGuardIgnoreJvmTimezone(String timezone) throws Exception {
        var source = dataSource();
        Flyway.configure()
                .dataSource(source)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        String java =
                Path.of(System.getProperty("java.home"), "bin", isWindows() ? "java.exe" : "java")
                        .toString();
        String classpath =
                System.getProperty(
                        "surefire.test.class.path", System.getProperty("java.class.path"));
        var builder =
                new ProcessBuilder(
                                java,
                                "-Duser.timezone=" + timezone,
                                "-cp",
                                classpath,
                                com.alibaba.qwen.code.managedagent.persistence.ToolPublicationRetentionClockFixtureMain.class
                                        .getName())
                        .redirectErrorStream(true);
        builder.environment().put("D1_MYSQL_URL", required("mysql.url"));
        builder.environment().put("D1_MYSQL_USER", required("mysql.user"));
        builder.environment().put("D1_MYSQL_PASSWORD", System.getProperty("mysql.password", ""));
        var process = builder.start();
        try {
            assertProcess(process, 0, "O4_RETENTION_CLOCK_OK");
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly();
                process.waitFor(5, TimeUnit.SECONDS);
            }
        }
    }

    private static int count(JdbcTemplate jdbc, String table, String tenant, String session) {
        Integer rows =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM "
                                + table
                                + " WHERE tenant_id = ? AND session_id = ?"
                                + (table.equals("ma_public_event")
                                        ? " AND stream_kind = 'TASK'"
                                        : ""),
                        Integer.class,
                        tenant,
                        session);
        return rows == null ? 0 : rows;
    }

    @Test
    @Order(11)
    void originalWorkspaceHoldersRecoverWithoutCurrentAuthority() throws Exception {
        var source = dataSource();
        Flyway.configure()
                .dataSource(source)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        var jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        var store =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc,
                        new ObjectMapper(),
                        Clock.systemUTC(),
                        ignored -> {},
                        new JdbcManagedWorkspaceRegistry(jdbc),
                        new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var authority =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(
                        jdbc, new DataSourceTransactionManager(source)));
        com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRecoveryContract.verify(
                source, jdbc, store, authority);
        com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRecoveryContract.verifyOperatorPrepare(
                source, jdbc, store, authority);
        com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRecoveryContract.verifySharedExecution(
                source, jdbc, store, authority);
    }

    @Test
    @Order(12)
    void admitsHookExecutionsWithoutReadingTheirHistoryOnMySql() throws Exception {
        DriverManagerDataSource dataSource = dataSource();
        Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        String session = "mysql-hooks-" + UUID.randomUUID();
        HookAdmissionHistory history =
                new HookAdmissionHistory(
                        dataSource, "mysql-hook-index", "mysql-hook-workspace", session);
        // Equal modulo 4, so both admissions run the same checks.
        HookAdmissionHistory.Admission early = history.admitUntil(18);
        HookAdmissionHistory.Admission late = history.admitUntil(2002);
        System.out.printf(
                "Hook admission at %d executions: %d SELECTs,"
                        + " %d statements, %.1f ms; at %d: %d SELECTs,"
                        + " %d statements, %.1f ms%n",
                early.history(),
                early.selects(),
                early.statements(),
                early.nanos() / 1e6,
                late.history(),
                late.selects(),
                late.statements(),
                late.nanos() / 1e6);
        assertThat(early.history()).isEqualTo(17);
        assertThat(late.history()).isEqualTo(2001);
        assertThat(early.selects())
                .as("lookups admitting execution %d", early.history())
                .isPositive();
        assertThat(early.statements()).isPositive();
        assertThat(late.selects()).isEqualTo(early.selects());
        assertThat(late.statements()).isEqualTo(early.statements());

        // Each admission lookup is an index lookup, not a scan of the
        // Session's Hook records. The lookups are the statements the store
        // ran above.
        JdbcTemplate jdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        jdbc.queryForList("ANALYZE TABLE ma_session_record");
        for (Object[] lookup :
                List.of(
                        new Object[] {
                            "uk_ma_hook_once", "hook_once_key = ?", "once-7"
                        },
                        new Object[] {
                            "uk_ma_hook_occurrence",
                            "hook_occurrence_id = ? AND hook_ordinal = ?",
                            "occurrence-7",
                            1
                        },
                        new Object[] {
                            "uk_ma_hook_occurrence", "hook_occurrence_id = ?", "occurrence-7"
                        },
                        new Object[] {
                            "idx_ma_hook_definition",
                            "hook_definition_id = ? AND hook_definition_revision = ?",
                            "catalog-1",
                            1
                        })) {
            Object[] arguments = new Object[lookup.length];
            arguments[0] = "mysql-hook-index";
            arguments[1] = session;
            System.arraycopy(lookup, 2, arguments, 2, lookup.length - 2);
            String query =
                    "SELECT record_resource_id FROM"
                            + " ma_session_record WHERE record_kind = 'DOMAIN'"
                            + " AND tenant_id = ? AND session_id = ? AND "
                            + lookup[1]
                            + " LIMIT 1";
            assertThat(history.sql()).as((String) lookup[1]).contains(query);
            // MySQL may intersect the index with the primary key; either way
            // the lookup reads the index, never every row of the table.
            assertThat(jdbc.queryForList("EXPLAIN " + query, arguments))
                    .as((String) lookup[1])
                    .singleElement()
                    .satisfies(
                            plan -> {
                                assertThat(plan.get("type")).isNotIn("ALL", "index");
                                assertThat(String.valueOf(plan.get("key")).split(","))
                                        .contains((String) lookup[0]);
                            });
        }
    }

    @Test
    @Order(13)
    void isolatesDefinitionTenantsByCaseOnMySql() {
        var source = dataSource();
        Flyway.configure()
                .dataSource(source)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        var store =
                new JdbcManagedAgentDefinitionStore(
                        new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(
                                source), new RequestDigests());
        var service =
                new ManagedAgentDefinitionService(store, new RequestDigests(), new ObjectMapper());
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        String tenant = UUID.randomUUID().toString();
        String agentId =
                inTransaction(transactions, () -> service.create(tenant, "create", DEFINITION))
                        .definition()
                        .id();
        String other = tenant.toUpperCase(Locale.ROOT);

        assertThat(store.latest(other, agentId)).isEmpty();
        assertThat(store.find(other, agentId, 1)).isEmpty();
        assertThatThrownBy(
                        () ->
                                inTransaction(
                                        transactions,
                                        () -> service.update(other, agentId, "update", DEFINITION)))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error -> {
                            assertThat(error.getStatus()).isEqualTo(404);
                            assertThat(error.getCode()).isEqualTo("agent_not_found");
                        });
        assertThat(store.latest(tenant, agentId)).isPresent();
        var otherCreated =
                inTransaction(transactions, () -> service.create(other, "create", DEFINITION));
        assertThat(otherCreated.replayed()).isFalse();
        assertThat(otherCreated.definition().id()).isNotEqualTo(agentId);
        var replay =
                inTransaction(transactions, () -> service.create(tenant, "create", DEFINITION));
        var otherReplay =
                inTransaction(transactions, () -> service.create(other, "create", DEFINITION));
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.definition().id()).isEqualTo(agentId);
        assertThat(otherReplay.replayed()).isTrue();
        assertThat(otherReplay.definition()).isEqualTo(otherCreated.definition());
    }

    @Test
    @Order(13)
    void keepsDefinitionCommandKeysCaseSensitiveOnMySql() {
        var source = dataSource();
        Flyway.configure()
                .dataSource(source)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        var store =
                new JdbcManagedAgentDefinitionStore(
                        new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(
                                source), new RequestDigests());
        var service =
                new ManagedAgentDefinitionService(store, new RequestDigests(), new ObjectMapper());
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        String tenant = UUID.randomUUID().toString();
        var first = inTransaction(transactions, () -> service.create(tenant, "Key", DEFINITION));
        var second = inTransaction(transactions, () -> service.create(tenant, "key", DEFINITION));

        assertThat(first.replayed()).isFalse();
        assertThat(second.replayed()).isFalse();
        assertThat(second.definition().id()).isNotEqualTo(first.definition().id());
        var replayFirst =
                inTransaction(transactions, () -> service.create(tenant, "Key", DEFINITION));
        var replaySecond =
                inTransaction(transactions, () -> service.create(tenant, "key", DEFINITION));
        assertThat(replayFirst.replayed()).isTrue();
        assertThat(replayFirst.definition()).isEqualTo(first.definition());
        assertThat(replaySecond.replayed()).isTrue();
        assertThat(replaySecond.definition()).isEqualTo(second.definition());
    }

    @Test
    @Order(13)
    void reportsDefinitionRevisionConflictsAndLeavesTheKeyRetryableOnMySql() {
        var source = dataSource();
        Flyway.configure()
                .dataSource(source)
                .locations("classpath:db/managed-schema")
                .load()
                .migrate();
        var jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        var store = new JdbcManagedAgentDefinitionStore(jdbc, new RequestDigests());
        var service =
                new ManagedAgentDefinitionService(store, new RequestDigests(), new ObjectMapper());
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        String tenant = UUID.randomUUID().toString();
        String agentId =
                inTransaction(transactions, () -> service.create(tenant, "create", DEFINITION))
                        .definition()
                        .id();
        var winnerRequest =
                new AgentDefinitionRequest(
                        DEFINITION.model(),
                        "Winner",
                        DEFINITION.tools(),
                        null,
                        null,
                        null,
                        DEFINITION.permissionPolicy(),
                        null,
                        null);
        var loserRequest =
                new AgentDefinitionRequest(
                        DEFINITION.model(),
                        "Loser",
                        DEFINITION.tools(),
                        null,
                        null,
                        null,
                        DEFINITION.permissionPolicy(),
                        null,
                        null);
        var winnerSource = dataSource();
        var winnerService =
                new ManagedAgentDefinitionService(
                        new JdbcManagedAgentDefinitionStore(new JdbcTemplate(winnerSource), new RequestDigests()),
                        new RequestDigests(),
                        new ObjectMapper());
        var winnerTransactions =
                new TransactionTemplate(new DataSourceTransactionManager(winnerSource));
        var raced = new AtomicBoolean();
        var racingJdbc =
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source) {
                    @Override
                    public <T> List<T> query(String sql, RowMapper<T> rowMapper, Object... args) {
                        List<T> result = super.query(sql, rowMapper, args);
                        if (sql.contains("ORDER BY revision DESC LIMIT 1")
                                && raced.compareAndSet(false, true)) {
                            // A separate connection commits after this transaction read revision 1.
                            inTransaction(
                                    winnerTransactions,
                                    () ->
                                            winnerService.update(
                                                    tenant, agentId, "winner", winnerRequest));
                        }
                        return result;
                    }
                };
        var racingService =
                new ManagedAgentDefinitionService(
                        new JdbcManagedAgentDefinitionStore(racingJdbc, new RequestDigests()),
                        new RequestDigests(),
                        new ObjectMapper());

        assertThatThrownBy(
                        () ->
                                inTransaction(
                                        transactions,
                                        () ->
                                                racingService.update(
                                                        tenant, agentId, "loser", loserRequest)))
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error -> {
                            assertThat(error.getStatus()).isEqualTo(409);
                            assertThat(error.getCode()).isEqualTo("agent_revision_conflict");
                        });
        assertThat(raced).isTrue();
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_agent_definition"
                                        + " WHERE tenant_id = ? AND agent_id = ?",
                                Integer.class,
                                tenant,
                                agentId))
                .isEqualTo(2);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_request_receipt"
                                        + " WHERE tenant_id = ? AND idempotency_key = 'loser'",
                                Integer.class,
                                tenant))
                .isZero();

        var retry =
                inTransaction(
                        transactions, () -> service.update(tenant, agentId, "loser", loserRequest));
        assertThat(retry.replayed()).isFalse();
        assertThat(retry.definition().revision()).isEqualTo("3");
        assertThat(
                        inTransaction(
                                        transactions,
                                        () ->
                                                service.update(
                                                        tenant, agentId, "loser", loserRequest))
                                .replayed())
                .isTrue();
        assertThat(store.latest(tenant, agentId).orElseThrow().revision()).isEqualTo(3);
    }

    private static Process startWorkspaceProcess(String action, String tenant, String sessionId)
            throws IOException {
        String java =
                Path.of(System.getProperty("java.home"), "bin", isWindows() ? "java.exe" : "java")
                        .toString();
        String classpath = System.getProperty("surefire.test.class.path");
        if (classpath == null || classpath.isBlank()) {
            classpath = System.getProperty("java.class.path");
        }
        ProcessBuilder builder =
                new ProcessBuilder(
                                java,
                                "-cp",
                                classpath,
                                WorkspaceCreationProcessFixtureMain.class.getName())
                        .redirectErrorStream(true);
        builder.environment().put("W0_MYSQL_URL", required("mysql.url"));
        builder.environment().put("W0_MYSQL_USER", required("mysql.user"));
        builder.environment().put("W0_MYSQL_PASSWORD", System.getProperty("mysql.password", ""));
        builder.environment().put("W0_TENANT", tenant);
        builder.environment().put("W0_ACTION", action);
        if (sessionId != null) {
            builder.environment().put("W0_SESSION", sessionId);
        }
        return builder.start();
    }

    private static void cleanupProcessFixture(JdbcTemplate jdbc) {
        Object[] scope = {
            ManagedSessionStoreProcessFixtureMain.TENANT,
            ManagedSessionStoreProcessFixtureMain.SESSION
        };
        jdbc.update(
                "DELETE FROM ma_resource_ref" + " WHERE tenant_id = ? AND session_id = ?", scope);
        jdbc.update("DELETE FROM ma_resource" + " WHERE tenant_id = ? AND session_id = ?", scope);
        jdbc.update(
                "DELETE FROM ma_session_journal_tx" + " WHERE tenant_id = ? AND session_id = ?",
                scope);
        jdbc.update(
                "DELETE FROM ma_session_head" + " WHERE tenant_id = ? AND session_id = ?", scope);
    }

    private static void awaitLeaseExpiry(JdbcTemplate jdbc) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while (System.nanoTime() < deadline) {
            Boolean expired =
                    jdbc.queryForObject(
                            "SELECT writer_lease_until < " + ManagedSchemaTime.SQL_NOW + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                            Boolean.class,
                            ManagedSessionStoreProcessFixtureMain.TENANT,
                            ManagedSessionStoreProcessFixtureMain.SESSION);
            if (Boolean.TRUE.equals(expired)) {
                return;
            }
            Thread.sleep(25);
        }
        throw new AssertionError("the crashed writer lease did not expire");
    }

    private static Process startStoreProcess(String action) throws IOException {
        String java =
                Path.of(System.getProperty("java.home"), "bin", isWindows() ? "java.exe" : "java")
                        .toString();
        String classpath = System.getProperty("surefire.test.class.path");
        if (classpath == null || classpath.isBlank()) {
            classpath = System.getProperty("java.class.path");
        }
        ProcessBuilder builder =
                new ProcessBuilder(
                                java,
                                "-cp",
                                classpath,
                                ManagedSessionStoreProcessFixtureMain.class.getName())
                        .redirectErrorStream(true);
        builder.environment().put("D1_MYSQL_URL", required("mysql.url"));
        builder.environment().put("D1_MYSQL_USER", required("mysql.user"));
        builder.environment().put("D1_MYSQL_PASSWORD", System.getProperty("mysql.password", ""));
        builder.environment().put("D1_PROCESS_ACTION", action);
        return builder.start();
    }

    private static void assertProcess(Process process, int exitCode, String marker)
            throws Exception {
        boolean finished = process.waitFor(30, TimeUnit.SECONDS);
        if (!finished) {
            process.destroyForcibly();
            process.waitFor(5, TimeUnit.SECONDS);
        }
        String output = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertThat(finished).as("Store process timed out:\n%s", output).isTrue();
        assertThat(process.exitValue()).as("Store process failed:\n%s", output).isEqualTo(exitCode);
        if (marker != null) {
            assertThat(output).contains(marker);
        }
    }

    @Test
    void publishesAndReadsStaticSkillResourcesAcrossStoreInstances() throws IOException {
        DriverManagerDataSource source = dataSource();
        Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
        JdbcTemplate jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        TransactionTemplate transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        JdbcManagedSessionStore resources = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String tenant = UUID.randomUUID().toString();
        String session = UUID.randomUUID().toString();
        String token = "s".repeat(32);
        inTransaction(transactions, () -> resources.acquireWriter(tenant, session, token,
                new AcquireWriterRequest("workspace", "writer", 60000L)));
        List<Map<String, Object>> skills = List.of(Map.of("name", "评审:review", "description", "Review changes",
                "body", "Read the original diff.\n", "base_directory", ".qwen/skills/review"));
        var published = inTransaction(transactions,
                () -> resources.publishAgentSkills(tenant, "workspace", session, skills));
        assertThat(inTransaction(transactions,
                () -> resources.publishAgentSkills(tenant, "workspace", session, skills))).isEqualTo(published);
        var reloaded = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source))
                .readResource(tenant, "workspace", session, published.resourceId(), token);
        assertThat(new ObjectMapper().readTree(reloaded.bytes())).isEqualTo(new ObjectMapper().valueToTree(skills));
        assertThat(reloaded.digest()).isEqualTo(published.digest());
        assertThat(reloaded.kind()).isEqualTo("managed-agent-skills");
        jdbc.update("UPDATE ma_resource SET inline_bytes = ? WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                "[]".getBytes(StandardCharsets.UTF_8), tenant, session, published.resourceId());
        assertThatThrownBy(() -> resources.readResource(tenant, "workspace", session, published.resourceId(), token))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_resource_corrupt"));
    }

    private static boolean isWindows() {
        return System.getProperty("os.name", "").toLowerCase().contains("win");
    }

    private static DriverManagerDataSource dataSource() {
        return new DriverManagerDataSource(
                required("mysql.url"),
                required("mysql.user"),
                System.getProperty("mysql.password", ""));
    }

    private static <T> T inTransaction(TransactionTemplate transactions, Supplier<T> operation) {
        return transactions.execute(status -> operation.get());
    }

    private static String sha256(String value) {
        try {
            return HexFormat.of()
                    .formatHex(
                            MessageDigest.getInstance("SHA-256")
                                    .digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    private static String required(String name) {
        String value = System.getProperty(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException(name + " is required");
        }
        return value;
    }
}
