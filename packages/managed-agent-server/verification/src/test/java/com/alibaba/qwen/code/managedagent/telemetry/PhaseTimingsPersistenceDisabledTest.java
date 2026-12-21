package com.alibaba.qwen.code.managedagent.telemetry;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentPersistenceConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedTelemetryConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceStream;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimingCollector;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessTransportFailure;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ActivityPage;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionActivityService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionTurnTimingsService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.lang.reflect.Proxy;
import java.net.URI;
import java.sql.Connection;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * Verifies {@code qwen.managed-agent.diagnostics.phase-timings-persistence-enabled=false}:
 * zero phase-timing SQL across Turn dispatch/retries and Tool execution, intact OTel spans/metrics,
 * 4-combination schema validation matrix, and consistent diagnostics degradation without missing-column queries.
 */
class PhaseTimingsPersistenceDisabledTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TENANT = "tenant-off";
    private static final String ACTOR = "actor-off";
    private static final String TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
    private static final String TRACEPARENT = "00-" + TRACE_ID + "-00f067aa0ba902b7-01";
    private static final AesGcmSecretProtector PROTECTOR =
            new AesGcmSecretProtector("test", new byte[32]);

    @Test
    void propertyDefaultsToEnabledAndBindsFalse() {
        assertThat(new ManagedAgentProperties().getDiagnostics().isPhaseTimingsPersistenceEnabled())
                .isTrue();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfig.class)
                .withPropertyValues("qwen.managed-agent.diagnostics.phase-timings-persistence-enabled=false")
                .run(context -> assertThat(context.getBean(ManagedAgentProperties.class)
                        .getDiagnostics().isPhaseTimingsPersistenceEnabled()).isFalse());
    }

    @Test
    void turnDispatchAndRetryIssueNoPhaseTimingSqlWhileExportingOtelSpansAndMetrics() {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        SimpleMeterRegistry meterRegistry = new SimpleMeterRegistry();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfig.class, ManagedTelemetryConfiguration.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                .withBean("testMeterRegistry", MeterRegistry.class, () -> meterRegistry)
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=",
                        "qwen.managed-agent.diagnostics.phase-timings-persistence-enabled=false")
                .run(context -> {
                    ManagedAgentProperties properties = context.getBean(ManagedAgentProperties.class);
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    ManagedMetrics metrics = context.getBean(ManagedMetrics.class);
                    assertThat(properties.getDiagnostics().isPhaseTimingsPersistenceEnabled()).isFalse();

                    JdbcDataSource rawSource = newH2("turn-disabled-otel");
                    ManagedSchema.initialize(rawSource);
                    JdbcTemplate setupJdbc = new ManagedSchemaJdbcTemplate(rawSource);
                    setupJdbc.execute("ALTER TABLE ma_turn DROP COLUMN phase_timings_json");
                    setupJdbc.execute("ALTER TABLE ma_tool_execution DROP COLUMN phase_timings_json");

                    List<String> capturedSql = new CopyOnWriteArrayList<>();
                    DataSource capturingSource = capturingDataSource(rawSource, capturedSql);
                    JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(capturingSource);
                    ManagedAgentStore store = new ManagedAgentStore(
                            jdbc, JSON, Clock.systemUTC(), events -> {},
                            new JdbcManagedWorkspaceRegistry(jdbc),
                            properties, mock(HarnessRules.class), null,
                            new JdbcManagedSessionSkills(jdbc, JSON, new RequestDigests(), null),
                            null, null, null, null, null, null, null, tracer, null, null);

                    StoreModels.Admission created = store.insertSessionCommand(
                            TENANT, ACTOR, "create_session", "idem-disabled-turn",
                            "req-digest-off", "qwen-code", null, "Disabled Turn",
                            List.of(Map.of("type", "text", "text", "hello")),
                            "payload-digest-off", null);
                    setupJdbc.update("UPDATE ma_turn SET traceparent = ? WHERE turn_id = ?",
                            TRACEPARENT, created.turnId());

                    AtomicInteger attempts = new AtomicInteger();
                    HarnessConnector harness = mock(HarnessConnector.class);
                    when(harness.isAvailable()).thenReturn(true);
                    when(harness.createOrLoad(TENANT, created.sessionId(), false)).thenAnswer(inv -> {
                        if (attempts.incrementAndGet() == 1) {
                            throw new HarnessTransportFailure("transient retryable failure",
                                    new IllegalStateException("network hiccup"));
                        }
                        TurnPhaseTimingCollector.recordClaimWaitMs(12L);
                        TurnPhaseTimingCollector.recordHarnessExchange(5L, 11L);
                        return new Attachment("boot-1", null, 0L, "epoch-1");
                    });
                    when(harness.submit(eq(TENANT), eq(created.sessionId()), anyString(), any(), anyString()))
                            .thenAnswer(inv -> {
                                TurnPhaseTimingCollector.recordHarnessExchange(14L, 33L);
                                return new Admission(0L, "epoch-1");
                            });
                    when(harness.stream(TENANT, created.sessionId(), 0L, "epoch-1"))
                            .thenReturn(singleTerminalStream(
                                    store.findTurn(TENANT, created.sessionId(), created.turnId())
                                            .orElseThrow().promptId()));
                    RuntimeWarmer warmer = mock(RuntimeWarmer.class);
                    when(warmer.isEnabled()).thenReturn(false);

                    properties.getDispatch().setRetryInitialDelay(Duration.ofMillis(1));
                    properties.getDispatch().setRetryMaxDelay(Duration.ofMillis(5));
                    ExecutorService pool = Executors.newCachedThreadPool();
                    AtomicReference<Future<?>> activeDrive = new AtomicReference<>();
                    ExecutorService capturingExecutor = mock(ExecutorService.class);
                    doAnswer(inv -> {
                        FutureTask<Void> task = new FutureTask<>(inv.getArgument(0), null);
                        activeDrive.set(task);
                        pool.execute(task);
                        return null;
                    }).when(capturingExecutor).execute(any(Runnable.class));
                    when(capturingExecutor.submit(any(Runnable.class)))
                            .thenAnswer(inv -> pool.submit((Runnable) inv.getArgument(0)));
                    HarnessCoordinator coordinator = new HarnessCoordinator(
                            store, harness, new HarnessEventProjector(), warmer,
                            capturingExecutor, Clock.systemUTC(), properties);
                    coordinator.configureTracer(tracer);
                    coordinator.configureMetrics(metrics);

                    capturedSql.clear();
                    try {
                        // First dispatch hits transient failure and schedules retry.
                        activeDrive.set(null);
                        coordinator.dispatch(TENANT, created.sessionId(), created.turnId());
                        assertThat(activeDrive.get()).isNotNull();
                        activeDrive.get().get(10, TimeUnit.SECONDS);
                        assertThat(attempts.get()).isEqualTo(1);
                        // Clear retry_after so the second dispatch claims immediately.
                        setupJdbc.update("UPDATE ma_turn SET retry_after = NULL WHERE turn_id = ?",
                                created.turnId());
                        // Second dispatch succeeds and completes the Turn.
                        activeDrive.set(null);
                        coordinator.dispatch(TENANT, created.sessionId(), created.turnId());
                        assertThat(activeDrive.get()).isNotNull();
                        activeDrive.get().get(10, TimeUnit.SECONDS);
                        assertThat(attempts.get()).isEqualTo(2);
                    } finally {
                        coordinator.close();
                        pool.shutdownNow();
                    }

                    assertThat(store.findTurn(TENANT, created.sessionId(), created.turnId())
                            .orElseThrow().status()).isEqualTo("COMPLETED");
                    assertThat(capturedSql)
                            .isNotEmpty()
                            .noneMatch(sql -> sql.toLowerCase(Locale.ROOT).contains("phase_timings_json"));

                    context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                    List<SpanData> spans = exporter.getFinishedSpanItems();
                    assertThat(spans).anySatisfy(span -> {
                        assertThat(span.getName()).isEqualTo("managed_agent.turn.dispatch");
                        assertThat(span.getAttributes().get(AttributeKey.stringKey("managed_agent.outcome")))
                                .isEqualTo("completed");
                        assertThat(span.getAttributes().get(AttributeKey.booleanKey("managed_agent.terminal")))
                                .isTrue();
                        assertThat(span.getAttributes().get(AttributeKey.longKey("managed_agent.attempt")))
                                .isEqualTo(2L);
                    });
                    assertThat(spans).anySatisfy(span -> {
                        assertThat(span.getName()).isEqualTo("managed_agent.turn.dispatch");
                        assertThat(span.getAttributes().get(AttributeKey.stringKey("managed_agent.outcome")))
                                .isEqualTo("retried");
                        assertThat(span.getAttributes().get(AttributeKey.longKey("managed_agent.attempt")))
                                .isEqualTo(1L);
                    });
                    assertThat(meterRegistry.find("managed.turn.dispatch.retries").counter())
                            .isNotNull()
                            .satisfies(counter -> assertThat(counter.count()).isEqualTo(1.0));
                });
    }

    @Test
    void toolExecutionIssuesNoTimingSqlOrApprovalBackfillWhenPersistenceDisabled() throws Exception {
        JdbcDataSource rawSource = newH2("tool-disabled-sql");
        ManagedSchema.initialize(rawSource);
        JdbcTemplate setupJdbc = new ManagedSchemaJdbcTemplate(rawSource);
        setupJdbc.execute("ALTER TABLE ma_tool_execution DROP COLUMN phase_timings_json");

        List<String> capturedSql = new CopyOnWriteArrayList<>();
        DataSource capturingSource = capturingDataSource(rawSource, capturedSql);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(capturingSource, PROTECTOR);
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(capturingSource);
        JdbcToolExecutionRepository executions = spy(new JdbcToolExecutionRepository(capturingSource, false));

        RuntimeScope scope = new RuntimeScope(TENANT, "ws-1", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "session");

        // Seed a decided ACTION row that mergePhaseTimings would otherwise query for approvalWaitMs backfill.
        setupJdbc.update(
                "INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, record_kind,"
                        + " domain, record_id, action_id, revision, action_version, state,"
                        + " options_json, prompt_id, gmt_create, settled_at, first_sequence)"
                        + " VALUES (?, 'ws-1', 'sess-tool-off', 'ACTION', 'action', 'act-1',"
                        + " 'act-1', 2, 1, 'decided',"
                        + " '{\"functionCallId\":\"call-off\",\"turnId\":\"prompt-1\",\"createdAt\":1000}',"
                        + " 'prompt-1', 1000, 1450, 1)",
                TENANT);

        RuntimeProvisioner provisioner = new RuntimeProvisioner() {
            @Override
            public boolean isUsable(RuntimeLease lease) {
                return true;
            }

            @Override
            public CompletableFuture<RuntimeLease> provision(RuntimeProvisionRequest request) {
                return CompletableFuture.completedFuture(new RuntimeLease(
                        "rt-inst-off",
                        URI.create("http://127.0.0.1:9"),
                        "token-off",
                        "lease-off",
                        1L));
            }

            @Override
            public void close() {
            }
        };
        RuntimeTransport transport = mock(RuntimeTransport.class);
        when(transport.acquire(any(), any())).thenReturn(CompletableFuture.completedFuture(null));
        when(transport.reclaimMount(any(), any())).thenReturn(CompletableFuture.completedFuture(null));
        when(transport.release(any(), any())).thenReturn(CompletableFuture.completedFuture(true));
        Map<String, Object> workerResult = Map.of(
                "executionStatus", "success",
                "responseParts", List.of(),
                "diagnostics", Map.of("measurements", Map.of(
                        "protocol", "managed-tool-measurements/1",
                        "executionDurationMs", 5L,
                        "executionOutcome", "success")));
        when(transport.executeV4(any(), any(), any(), any(), any())).thenReturn(
                CompletableFuture.completedFuture(Map.of("state", "settled", "result", workerResult)));
        CountDownLatch acknowledged = new CountDownLatch(1);
        when(transport.acknowledgeV4(any(), any(), any(), any(), any())).thenAnswer(inv -> {
            acknowledged.countDown();
            return CompletableFuture.completedFuture(null);
        });

        Map<String, Object> reference = Map.of(
                "sessionId", "rt-sess-off", "promptId", "prompt-1", "callId", "call-off",
                "argsDigest", "sha256:" + "a".repeat(64), "resultProtocol", 4);

        String executionCallId;
        try (RuntimeBrokerService broker = new RuntimeBrokerService(
                id -> CompletableFuture.completedFuture(scope),
                provisioner, transport, bindings, sessions, executions,
                "broker-off", Duration.ofSeconds(30), Duration.ofSeconds(30))) {
            broker.configurePhaseTimingsPersistence(false);
            broker.acquire("sess-tool-off", "rt-sess-off", "bootstrap")
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            capturedSql.clear();
            ToolExecutionRecord created = broker.createExecution(
                            "sess-tool-off", "rt-sess-off", "idem-off", reference)
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            executionCallId = created.getExecutionCallId();

            assertThat(acknowledged.await(10, TimeUnit.SECONDS)).isTrue();
            long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
            while (System.nanoTime() < deadline) {
                ToolExecutionRecord current = executions.findByExecutionCallId(executionCallId);
                if (current != null && current.getState() == ToolExecutionRecord.State.SETTLED) {
                    break;
                }
                Thread.sleep(10L);
            }
        }

        // Dispatcher must not invoke mergePhaseTimings at all when persistence is disabled.
        verify(executions, never()).mergePhaseTimings(anyString(), any());
        verify(executions, never()).mergePhaseTimingsByToolCall(anyString(), anyString(), anyString(), any());

        // Direct merge calls on the disabled repository must also be zero-SQL no-ops.
        executions.mergePhaseTimings(executionCallId, new ToolPhaseTimings(10L, 20L, 30L, 40L));
        assertThat(executions.mergePhaseTimingsByToolCall(
                "sess-tool-off", "prompt-1", "call-off", new ToolPhaseTimings(10L, null, null, null)))
                .isZero();

        assertThat(executions.findByExecutionCallId(executionCallId).getState())
                .isEqualTo(ToolExecutionRecord.State.SETTLED);
        assertThat(capturedSql)
                .isNotEmpty()
                .noneMatch(sql -> sql.toLowerCase(Locale.ROOT).contains("phase_timings_json"))
                .noneMatch(sql -> sql.toLowerCase(Locale.ROOT).contains("ma_session_record"));

        // Non-diagnostic harness-execution lookup must also work without phase_timings_json.
        try (Connection connection = rawSource.getConnection()) {
            connection.setAutoCommit(false);
            assertThat(JdbcToolExecutionRepository.findHarnessExecutions(
                    connection, TENANT, "sess-tool-off")).hasSize(1);
            connection.rollback();
        }
    }

    @Test
    void diagnosticsHandleDisabledPersistenceConsistentlyAcrossMissingAndPopulatedColumns() {
        // Case 1: Both phase_timings_json columns are absent; traceparent is present.
        JdbcDataSource absentSource = newH2("diag-disabled-absent");
        ManagedSchema.initialize(absentSource);
        JdbcTemplate absentSetup = new ManagedSchemaJdbcTemplate(absentSource);
        absentSetup.execute("ALTER TABLE ma_turn DROP COLUMN phase_timings_json");
        absentSetup.execute("ALTER TABLE ma_tool_execution DROP COLUMN phase_timings_json");
        verifyDisabledDiagnostics(absentSource, false);

        // Case 2: Both columns exist with pre-existing timings; disabled mode ignores them and never deletes them.
        JdbcDataSource populatedSource = newH2("diag-disabled-populated");
        ManagedSchema.initialize(populatedSource);
        verifyDisabledDiagnostics(populatedSource, true);
    }

    @Test
    void persistenceConfigurationValidatesFourColumnMatrixWhenSchemaInitializationDisabled() {
        for (boolean hasTurnCol : new boolean[] {true, false}) {
            for (boolean hasToolCol : new boolean[] {true, false}) {
                JdbcDataSource source = newH2("matrix-" + hasTurnCol + "-" + hasToolCol);
                ManagedSchema.initialize(source);
                JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
                if (!hasTurnCol) {
                    jdbc.execute("ALTER TABLE ma_turn DROP COLUMN phase_timings_json");
                }
                if (!hasToolCol) {
                    jdbc.execute("ALTER TABLE ma_tool_execution DROP COLUMN phase_timings_json");
                }

                // Disabled mode accepts all four combinations through ManagedAgentPersistenceConfiguration.
                new ApplicationContextRunner()
                        .withUserConfiguration(PropertiesConfig.class, ManagedAgentPersistenceConfiguration.class)
                        .withBean("managedAgentDataSource", DataSource.class, () -> source)
                        .withPropertyValues(
                                "qwen.managed-agent.schema.initialize-enabled=false",
                                "qwen.managed-agent.diagnostics.phase-timings-persistence-enabled=false")
                        .run(context -> {
                            assertThat(context).hasNotFailed();
                            assertThat(context.getBean("managedJdbcTemplate", JdbcTemplate.class)).isNotNull();
                        });

                // Enabled mode accepts only (true, true) and fails closed when either column is missing.
                new ApplicationContextRunner()
                        .withUserConfiguration(PropertiesConfig.class, ManagedAgentPersistenceConfiguration.class)
                        .withBean("managedAgentDataSource", DataSource.class, () -> source)
                        .withPropertyValues("qwen.managed-agent.schema.initialize-enabled=false")
                        .run(context -> {
                            if (hasTurnCol && hasToolCol) {
                                assertThat(context).hasNotFailed();
                            } else {
                                assertThat(context).hasFailed();
                                assertThat(context.getStartupFailure())
                                        .hasRootCauseMessage("Managed schema column is missing: "
                                                + (!hasTurnCol
                                                        ? "ma_turn.phase_timings_json"
                                                        : "ma_tool_execution.phase_timings_json"));
                            }
                        });

                // Present phase_timings_json column with wrong width must still fail even when disabled.
                if (hasTurnCol) {
                    jdbc.execute("ALTER TABLE ma_turn ALTER COLUMN phase_timings_json VARCHAR(256)");
                    assertThatThrownBy(() -> ManagedSchema.validate(
                            source, ManagedSchema.ValidationOptions.forPhaseTimingsPersistence(false)))
                            .isInstanceOf(IllegalStateException.class)
                            .rootCause()
                            .hasMessageContaining("Managed schema identity width differs: ma_turn.phase_timings_json");
                }
            }
        }
    }

    private static void verifyDisabledDiagnostics(JdbcDataSource rawSource, boolean seedLegacyTimings) {
        List<String> capturedSql = new CopyOnWriteArrayList<>();
        DataSource capturingSource = capturingDataSource(rawSource, capturedSql);
        JdbcTemplate rawJdbc = new ManagedSchemaJdbcTemplate(rawSource);
        JdbcTemplate capturingJdbc = new ManagedSchemaJdbcTemplate(capturingSource);

        ManagedAgentProperties disabled = new ManagedAgentProperties();
        disabled.getDiagnostics().setPhaseTimingsPersistenceEnabled(false);
        disabled.getDiagnostics().setExposeTraceId(true);

        ManagedAgentStore disabledStore = new ManagedAgentStore(
                capturingJdbc, JSON, Clock.systemUTC(), events -> {},
                new JdbcManagedWorkspaceRegistry(capturingJdbc),
                disabled, mock(HarnessRules.class), null,
                new JdbcManagedSessionSkills(capturingJdbc, JSON, new RequestDigests(), null),
                null, null, null, null, null, null, null, null, null, null);
        StoreModels.Admission created = disabledStore.insertSessionCommand(
                TENANT, ACTOR, "create_session", "idem-diag-" + seedLegacyTimings,
                "req-diag", "qwen-code", null, "Diag Session",
                List.of(Map.of("type", "text", "text", "hello")),
                "payload-diag", null);
        rawJdbc.update("UPDATE ma_turn SET traceparent = ? WHERE turn_id = ?",
                TRACEPARENT, created.turnId());

        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(rawSource, PROTECTOR);
        JdbcToolExecutionRepository disabledRepo = new JdbcToolExecutionRepository(capturingSource, false);
        RuntimeBindingRecord binding = bindings.findOrCreate(new RuntimeProvisionRequest(
                new RuntimeScope(TENANT, "ws-diag", "1", "/workspace",
                        WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace"),
                null, "local-process", "storage-diag"));
        disabledRepo.findOrCreate(new ToolExecutionRecord(
                "exec-diag", "idem-exec-diag", binding.getBindingId(), binding.getGeneration(),
                created.sessionId(), "rt-diag", created.turnId(), "call-diag",
                "sha256:" + "a".repeat(64),
                Map.of("sessionId", "rt-diag", "promptId", created.turnId(),
                        "callId", "call-diag", "argsDigest", "sha256:" + "a".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));
        rawJdbc.update("UPDATE ma_tool_execution SET traceparent = ? WHERE execution_call_id = ?",
                TRACEPARENT, "exec-diag");

        if (seedLegacyTimings) {
            rawJdbc.update("UPDATE ma_turn SET phase_timings_json = ? WHERE turn_id = ?",
                    new TurnPhaseTimings(50L, 10L, 20L, null, 1).toJson(), created.turnId());
            rawJdbc.update("UPDATE ma_tool_execution SET phase_timings_json = ? WHERE execution_call_id = ?",
                    new ToolPhaseTimings(100L, 20L, 30L, 40L).toJson(), "exec-diag");
        }

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        ManagedSessionTurnTimingsService turnService =
                new ManagedSessionTurnTimingsService(sessions, disabledStore, disabled, JSON);

        capturedSql.clear();
        JsonNode turnExposed = turnService.query(TENANT, ACTOR, created.sessionId(), null, null, null);
        assertThat(turnExposed.path("availability").asText()).isEqualTo("partial");
        assertThat(turnExposed.path("items")).hasSize(1);
        assertThat(turnExposed.path("items").get(0).path("phaseTimings").isNull()).isTrue();
        assertThat(turnExposed.path("items").get(0).path("traceId").asText()).isEqualTo(TRACE_ID);
        assertThat(capturedSql)
                .noneMatch(sql -> sql.toLowerCase(Locale.ROOT).contains("phase_timings_json"));

        // With expose-trace-id=false, traceId is null and availability is unsupported (no side-channel leak).
        disabled.getDiagnostics().setExposeTraceId(false);
        JsonNode turnMasked = turnService.query(TENANT, ACTOR, created.sessionId(), null, null, null);
        assertThat(turnMasked.path("availability").asText()).isEqualTo("unsupported");
        assertThat(turnMasked.path("items").get(0).path("phaseTimings").isNull()).isTrue();
        assertThat(turnMasked.path("items").get(0).path("traceId").isNull()).isTrue();

        // With expose-trace-id=true and no recorded traceparent, availability is also unsupported.
        disabled.getDiagnostics().setExposeTraceId(true);
        rawJdbc.update("UPDATE ma_turn SET traceparent = NULL WHERE turn_id = ?", created.turnId());
        JsonNode turnNoTrace = turnService.query(TENANT, ACTOR, created.sessionId(), null, null, null);
        assertThat(turnNoTrace.path("availability").asText()).isEqualTo("unsupported");
        assertThat(turnNoTrace.path("items").get(0).path("phaseTimings").isNull()).isTrue();
        assertThat(turnNoTrace.path("items").get(0).path("traceId").isNull()).isTrue();
        rawJdbc.update("UPDATE ma_turn SET traceparent = ? WHERE turn_id = ?",
                TRACEPARENT, created.turnId());

        // Authorization rules still hold.
        when(sessions.requireReadableSession("other-tenant", ACTOR, created.sessionId()))
                .thenThrow(new ManagedAgentException(404, "not_found", "Session not found."));
        assertThatThrownBy(() -> turnService.query(
                "other-tenant", ACTOR, created.sessionId(), null, null, null))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status")
                .isEqualTo(404);

        // Tool diagnostics: expose-trace-id=true returns executionDurationMs + traceId with phaseTimings=null.
        disabled.getDiagnostics().setExposeTraceId(true);
        ManagedExtensionRecordStore records = mock(ManagedExtensionRecordStore.class);
        stubReadyToolActivity(records, created.sessionId(), "call-diag", "exec-diag", "420");
        ManagedSessionActivityService activityService = new ManagedSessionActivityService(
                sessions, records, null, disabledRepo, disabled);

        capturedSql.clear();
        JsonNode toolExposed = activityService.list(TENANT, ACTOR, created.sessionId(), "tools", null, 50);
        JsonNode toolItem = toolExposed.path("items").get(0);
        assertThat(toolItem.at("/measurements/executionDurationMs").asText()).isEqualTo("420");
        assertThat(toolItem.path("phaseTimings").isNull()).isTrue();
        assertThat(toolItem.path("traceId").asText()).isEqualTo(TRACE_ID);
        assertThat(capturedSql)
                .noneMatch(sql -> sql.toLowerCase(Locale.ROOT).contains("phase_timings_json"));

        // Tool diagnostics with both persistence=false and expose-trace-id=false skips repository completely.
        disabled.getDiagnostics().setExposeTraceId(false);
        ToolExecutionRepository unusedRepo = mock(ToolExecutionRepository.class);
        ManagedSessionActivityService shortCircuitActivity = new ManagedSessionActivityService(
                sessions, records, null, unusedRepo, disabled);
        JsonNode toolMasked = shortCircuitActivity.list(TENANT, ACTOR, created.sessionId(), "tools", null, 50);
        assertThat(toolMasked.path("items").get(0).at("/measurements/executionDurationMs").asText())
                .isEqualTo("420");
        assertThat(toolMasked.path("items").get(0).path("phaseTimings").isNull()).isTrue();
        assertThat(toolMasked.path("items").get(0).path("traceId").isNull()).isTrue();
        verifyNoInteractions(unusedRepo);

        // Legacy data must remain untouched when persistence is toggled off.
        if (seedLegacyTimings) {
            assertThat(rawJdbc.queryForObject(
                    "SELECT phase_timings_json FROM ma_turn WHERE turn_id = ?",
                    String.class, created.turnId())).contains("claimWaitMs");
            assertThat(rawJdbc.queryForObject(
                    "SELECT phase_timings_json FROM ma_tool_execution WHERE execution_call_id = ?",
                    String.class, "exec-diag")).contains("approvalWaitMs");
        }
    }

    private static void stubReadyToolActivity(ManagedExtensionRecordStore records, String sessionId,
            String functionCallId, String executionCallId, String durationMs) {
        ObjectNode stats = JSON.createObjectNode()
                .put("readiness", "ready")
                .put("coverageStartSequence", "1")
                .put("startedAt", "2026-12-21T00:00:00Z");
        stats.putArray("coverageReasons");
        when(records.findActivityStatistics(TENANT, sessionId)).thenReturn(stats);
        when(records.diagnosticReadRevision(TENANT, sessionId)).thenReturn("1");
        when(records.diagnosticCommittedSequence(TENANT, sessionId)).thenReturn("10");
        ObjectNode item = JSON.createObjectNode()
                .put("invocationId", "inv-1")
                .put("assistantMessageId", "msg-1")
                .put("ordinal", 0)
                .put("toolName", "run_shell_command")
                .put("toolKind", "hosted")
                .put("admission", "allowed")
                .put("execution", "success")
                .put("delivery", "complete")
                .put("capture", "complete")
                .put("requestSequence", "2")
                .put("requestedAt", 1000L)
                .put("functionCallId", functionCallId)
                .put("executionCallId", executionCallId);
        item.putNull("providerCallId");
        item.putNull("taskId");
        item.putNull("serverId");
        item.putNull("file");
        item.putNull("skill");
        item.putObject("measurements").put("executionDurationMs", durationMs);
        when(records.listActivity(eq(TENANT), eq(sessionId), anyString(), anyLong(), any(), any(), anyInt()))
                .thenReturn(new ActivityPage(List.of(item), false, false, null, null));
        when(records.findTasks(eq(TENANT), eq(sessionId), any())).thenReturn(Map.of());
    }

    private static SourceStream singleTerminalStream(String promptId) {
        return new SourceStream() {
            private boolean emitted;

            @Override
            public String eventEpoch() {
                return "epoch-1";
            }

            @Override
            public SourceEvent next() {
                if (emitted) {
                    return null;
                }
                emitted = true;
                return new SourceEvent(1L, "turn_complete", Map.of("stopReason", "end_turn"),
                        promptId, Map.of());
            }

            @Override
            public void close() {
            }
        };
    }

    private static DataSource capturingDataSource(DataSource delegate, List<String> capturedSql) {
        return (DataSource) Proxy.newProxyInstance(
                DataSource.class.getClassLoader(),
                new Class<?>[] {DataSource.class},
                (proxy, method, args) -> {
                    Object result = method.invoke(delegate, args);
                    if ("getConnection".equals(method.getName()) && result instanceof Connection connection) {
                        return capturingConnection(connection, capturedSql);
                    }
                    return result;
                });
    }

    private static Connection capturingConnection(Connection delegate, List<String> capturedSql) {
        return (Connection) Proxy.newProxyInstance(
                Connection.class.getClassLoader(),
                new Class<?>[] {Connection.class},
                (proxy, method, args) -> {
                    if ("prepareStatement".equals(method.getName())
                            && args != null && args.length > 0 && args[0] instanceof String sql) {
                        capturedSql.add(sql);
                    }
                    return method.invoke(delegate, args);
                });
    }

    private static JdbcDataSource newH2(String prefix) {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + prefix + "-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfig {
    }
}
