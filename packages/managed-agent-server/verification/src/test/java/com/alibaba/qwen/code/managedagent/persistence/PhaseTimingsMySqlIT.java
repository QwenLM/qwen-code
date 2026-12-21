package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolExecutionPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.sql.Connection;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

class PhaseTimingsMySqlIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private static final String TRACE_PARENT =
            "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";

    private IsolatedManagedSchemaMySqlTestDatabase database;
    private DataSource source;
    private JdbcTemplate jdbc;

    @BeforeEach
    void initialize() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        source = database.source();
        Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load().migrate();
        ManagedSchema.validate(source);
        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(7);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        jdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,status,approval_mode,"
                        + "gmt_create,gmt_modified) VALUES (?,?,'agent','ACTIVE','manual',0,0)",
                TENANT, SESSION);
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,"
                        + "payload_digest,status,gmt_create,gmt_modified,version)"
                        + " VALUES (?,?,'turn','prompt','[]','sha256:" + "a".repeat(64)
                        + "','RUNNING',0,0,7)",
                TENANT, SESSION);
    }

    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void mergesAndReadsTurnPhaseTimingsOnMysqlWithoutChangingTurnState() {
        AgentTurnPhaseTimings turns = new AgentTurnPhaseTimings(jdbc);
        turns.mergeTurnPhaseTimings(TENANT, SESSION, "turn",
                new TurnPhaseTimings(120L, 30L, 400L, 900L, 2));
        turns.mergeTurnPhaseTimings(TENANT, SESSION, "turn",
                new TurnPhaseTimings(null, 50L, 500L, 1200L, 1));
        jdbc.update("UPDATE ma_turn SET traceparent = ? WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = ?", TRACE_PARENT, TENANT, SESSION, "turn");

        TurnPhaseDiagnostics diagnostics = turns.findTurnPhaseDiagnostics(TENANT, SESSION, "turn")
                .orElseThrow();
        assertThat(diagnostics.phaseTimings())
                .isEqualTo(new TurnPhaseTimings(120L, 50L, 500L, 1200L, 2));
        assertThat(diagnostics.traceId()).isEqualTo("0123456789abcdef0123456789abcdef");
        assertThat(turns.listTurnPhaseDiagnostics(TENANT, SESSION)).hasSize(1);
        assertThat(turns.findTurnPhaseDiagnosticsByPromptIds(TENANT, SESSION, List.of("prompt")))
                .hasSize(1);

        Map<String, Object> row = jdbc.queryForMap("SELECT status, payload_digest, version"
                + " FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                TENANT, SESSION, "turn");
        assertThat(row.get("status")).isEqualTo("RUNNING");
        assertThat(row.get("payload_digest")).isEqualTo("sha256:" + "a".repeat(64));
        assertThat(((Number) row.get("version")).longValue()).isEqualTo(7L);

        jdbc.update("UPDATE ma_turn SET traceparent = ? WHERE tenant_id = ? AND session_id = ?"
                + " AND turn_id = ?", "00-0123-not-valid", TENANT, SESSION, "turn");
        assertThat(turns.findTurnPhaseDiagnostics(TENANT, SESSION, "turn")
                .orElseThrow().traceId()).isNull();
    }

    @Test
    void turnPhaseTimingsMergeKeepsAnotherWriterThatLandsBeforeItsUpdate() {
        TurnPhaseTimings peer = new TurnPhaseTimings(120L, null, null, null, 3);
        JdbcTemplate racing = new ManagedSchemaJdbcTemplate(source) {
            private boolean raced;

            @Override
            public int update(String sql, Object... args) {
                if (!raced && sql.startsWith("UPDATE ma_turn SET phase_timings_json")) {
                    raced = true;
                    new AgentTurnPhaseTimings(jdbc).mergeTurnPhaseTimings(TENANT, SESSION, "turn", peer);
                }
                return super.update(sql, args);
            }
        };

        new AgentTurnPhaseTimings(racing).mergeTurnPhaseTimings(TENANT, SESSION, "turn",
                new TurnPhaseTimings(null, 50L, 500L, null, 1));

        assertThat(new AgentTurnPhaseTimings(jdbc).findTurnPhaseDiagnostics(TENANT, SESSION, "turn")
                .orElseThrow().phaseTimings())
                .isEqualTo(new TurnPhaseTimings(120L, 50L, 500L, null, 3));
    }

    @Test
    void mergesToolExecutionPhaseTimingsAndActionApprovalWaitOnMysql() {
        JdbcToolExecutionRepository executions = prepareToolExecution("exec-approval", "call");
        executions.mergePhaseTimings("exec-approval", new ToolPhaseTimings(null, 20L, 30L, 40L));
        executions.mergePhaseTimingsByToolCall(SESSION, "turn", "call",
                new ToolPhaseTimings(null, 25L, 35L, 45L));
        assertThat(executions.findPhaseDiagnostics("exec-approval").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(null, 25L, 35L, 45L));

        String actionId = "tool_approval_" + "a".repeat(32);
        insertDecidedAction(actionId, "call", 1000L, 2500L);
        ObjectNode options = JSON.createObjectNode().put("turnId", "turn")
                .put("functionCallId", "call").put("createdAt", 1000L);
        ObjectNode event = JSON.createObjectNode().put("occurredAt", 2500L);
        ActionApprovalWaitTiming.recordDecidedApprovalWait(jdbc, TENANT, SESSION, options, event);
        assertThat(executions.findPhaseDiagnostics("exec-approval").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(1500L, 25L, 35L, 45L));

        ActionApprovalWaitTiming.recordDecidedApprovalWait(jdbc, TENANT, SESSION, options,
                JSON.createObjectNode().put("occurredAt", 9000L));
        assertThat(executions.findPhaseDiagnostics("exec-approval").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(1500L, 25L, 35L, 45L));
    }

    @Test
    void mergePhaseTimingsBackfillsSettledActionApprovalWaitOnMysql() {
        JdbcToolExecutionRepository executions = prepareToolExecution("exec-backfill", "call-bf");
        insertDecidedAction("tool_approval_" + "c".repeat(32), "call-bf", 1000L, 2200L);
        executions.mergePhaseTimings("exec-backfill",
                new ToolPhaseTimings(null, 10L, 20L, 30L));
        assertThat(executions.findPhaseDiagnostics("exec-backfill").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(1200L, 10L, 20L, 30L));

        insertDecidedAction("tool_approval_" + "d".repeat(32), "call-bf", 5000L, 9000L);
        executions.mergePhaseTimings("exec-backfill",
                new ToolPhaseTimings(null, 11L, 21L, 31L));
        assertThat(executions.findPhaseDiagnostics("exec-backfill").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(1200L, 11L, 21L, 31L));
    }

    @Test
    void approvalWaitMergeTimesOutInsteadOfStallingTheDecisionUnderMysqlRowLock() throws Exception {
        JdbcToolExecutionRepository executions = prepareToolExecution("exec-lock", "call-lock");
        String actionId = "tool_approval_" + "b".repeat(32);
        insertDecidedAction(actionId, "call-lock", 1000L, 2500L);
        TransactionTemplate transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        CountDownLatch locked = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            var blocker = executor.submit(() -> transactions.executeWithoutResult(status -> {
                jdbc.queryForList("SELECT execution_call_id FROM ma_tool_execution"
                        + " WHERE execution_call_id = ? FOR UPDATE", String.class, "exec-lock");
                locked.countDown();
                try {
                    release.await(15, TimeUnit.SECONDS);
                } catch (InterruptedException error) {
                    throw new IllegalStateException(error);
                }
            }));
            try {
                assertThat(locked.await(5, TimeUnit.SECONDS)).isTrue();
                long start = System.nanoTime();
                ActionApprovalWaitTiming.recordDecidedApprovalWait(jdbc, TENANT, SESSION,
                        JSON.createObjectNode().put("turnId", "turn")
                                .put("functionCallId", "call-lock").put("createdAt", 1000L),
                        JSON.createObjectNode().put("occurredAt", 2500L));
                long elapsedMs = (System.nanoTime() - start) / 1_000_000L;
                assertThat(elapsedMs).isLessThan(5000L);
            } finally {
                release.countDown();
            }
            blocker.get(5, TimeUnit.SECONDS);
        }
        assertThat(executions.findPhaseDiagnostics("exec-lock").orElseThrow().phaseTimings())
                .isNull();
    }

    @Test
    void listsTenantScopedToolPhaseDiagnosticsAcrossSharedSessionIdsOnMysql() {
        JdbcToolExecutionRepository executions = prepareToolExecution("exec-tenant-a", "call-shared");
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(
                source, new AesGcmSecretProtector("test", new byte[32]));
        RuntimeBindingRecord bindingB = bindings.findOrCreate(new RuntimeProvisionRequest(
                new RuntimeScope("tenant-b", "workspace", "1", "/workspace",
                        WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace"),
                null, "local-process", "storage-tenant-b"));
        executions.findOrCreate(new ToolExecutionRecord(
                "exec-tenant-b", "idem-exec-tenant-b", bindingB.getBindingId(),
                bindingB.getGeneration(), SESSION, "rt-session-b", "turn", "call-shared",
                "sha256:" + "b".repeat(64),
                Map.of("sessionId", "rt-session-b", "promptId", "turn", "callId", "call-shared",
                        "argsDigest", "sha256:" + "b".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));
        executions.findOrCreate(new ToolExecutionRecord(
                "exec-tenant-b-only", "idem-exec-tenant-b-only", bindingB.getBindingId(),
                bindingB.getGeneration(), SESSION, "rt-session-b", "turn", "call-b-only",
                "sha256:" + "c".repeat(64),
                Map.of("sessionId", "rt-session-b", "promptId", "turn", "callId", "call-b-only",
                        "argsDigest", "sha256:" + "c".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));

        executions.mergePhaseTimings("exec-tenant-a", new ToolPhaseTimings(11L, 22L, 33L, 44L));
        executions.mergePhaseTimings("exec-tenant-b", new ToolPhaseTimings(901L, 902L, 903L, 904L));
        executions.mergePhaseTimings("exec-tenant-b-only", new ToolPhaseTimings(555L, null, null, null));
        jdbc.update("UPDATE ma_tool_execution SET traceparent = ? WHERE execution_call_id = ?",
                TRACE_PARENT, "exec-tenant-a");
        jdbc.update("UPDATE ma_tool_execution SET traceparent = ? WHERE execution_call_id = ?",
                "00-FEDCBA9876543210FEDCBA9876543210-0123456789abcdef-01", "exec-tenant-b");

        List<ToolExecutionPhaseDiagnostics> tenantAByCalls =
                executions.listPhaseDiagnosticsByToolCalls(TENANT, SESSION, List.of("call-shared", "call-b-only"));
        assertThat(tenantAByCalls).hasSize(1);
        assertThat(tenantAByCalls.getFirst().executionCallId()).isEqualTo("exec-tenant-a");
        assertThat(tenantAByCalls.getFirst().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(11L, 22L, 33L, 44L));
        assertThat(tenantAByCalls.getFirst().traceId()).isEqualTo("0123456789abcdef0123456789abcdef");

        List<ToolExecutionPhaseDiagnostics> tenantASession =
                executions.listPhaseDiagnosticsBySession(TENANT, SESSION);
        assertThat(tenantASession).extracting(ToolExecutionPhaseDiagnostics::executionCallId)
                .containsExactly("exec-tenant-a");

        List<ToolExecutionPhaseDiagnostics> tenantBByCalls =
                executions.listPhaseDiagnosticsByToolCalls("tenant-b", SESSION, List.of("call-shared", "call-b-only"));
        assertThat(tenantBByCalls).extracting(ToolExecutionPhaseDiagnostics::executionCallId)
                .containsExactly("exec-tenant-b", "exec-tenant-b-only");
        assertThat(tenantBByCalls.getFirst().traceId()).isEqualTo("fedcba9876543210fedcba9876543210");

        List<ToolExecutionPhaseDiagnostics> tenantBSession =
                executions.listPhaseDiagnosticsBySession("tenant-b", SESSION);
        assertThat(tenantBSession).extracting(ToolExecutionPhaseDiagnostics::executionCallId)
                .containsExactly("exec-tenant-b", "exec-tenant-b-only");

        assertThat(executions.listPhaseDiagnosticsBySession(" ", SESSION)).isEmpty();
        assertThat(executions.listPhaseDiagnosticsByToolCalls("unknown-tenant", SESSION, List.of("call-shared")))
                .isEmpty();
    }

    @Test
    void externallyManagedMysqlSchemaFourColumnMatrixAndDisabledReadsWithoutFlywayHistory()
            throws Exception {
        ManagedSchema.ValidationOptions disabledValidation =
                ManagedSchema.ValidationOptions.forPhaseTimingsPersistence(false);
        for (boolean hasTurnCol : new boolean[] {true, false}) {
            for (boolean hasToolCol : new boolean[] {true, false}) {
                try (var externalDb = new IsolatedManagedSchemaMySqlTestDatabase()) {
                    DataSource extSource = externalDb.source();
                    // Initialize canonical schema directly without Flyway history to simulate externally managed DB.
                    ManagedSchema.initialize(extSource);
                    JdbcTemplate extJdbc = new ManagedSchemaJdbcTemplate(extSource);
                    assertThat(extJdbc.queryForList(
                            "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES"
                                    + " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'flyway_schema_history'",
                            String.class)).isEmpty();
                    if (!hasTurnCol) {
                        extJdbc.execute("ALTER TABLE ma_turn DROP COLUMN phase_timings_json");
                    }
                    if (!hasToolCol) {
                        extJdbc.execute("ALTER TABLE ma_tool_execution DROP COLUMN phase_timings_json");
                    }

                    // Disabled mode accepts all four column combinations.
                    ManagedSchema.validate(extSource, disabledValidation);

                    // Enabled (strict) mode accepts only (present, present) and fails on either missing column.
                    if (hasTurnCol && hasToolCol) {
                        ManagedSchema.validate(extSource);
                    } else {
                        String missingCol = !hasTurnCol
                                ? "ma_turn.phase_timings_json"
                                : "ma_tool_execution.phase_timings_json";
                        assertThatThrownBy(() -> ManagedSchema.validate(extSource))
                                .isInstanceOf(IllegalStateException.class)
                                .rootCause()
                                .hasMessageContaining("Managed schema column is missing: " + missingCol);
                    }

                    // Exercise real Turn & Tool reads and diagnostics on the (absent, absent) schema.
                    if (!hasTurnCol && !hasToolCol) {
                        verifyDisabledMysqlQueriesWithoutColumns(extSource, extJdbc);

                        // Re-applying V7 columns restores strict validation compatibility.
                        extJdbc.execute("ALTER TABLE ma_turn ADD COLUMN phase_timings_json VARCHAR(1024)");
                        extJdbc.execute("ALTER TABLE ma_tool_execution ADD COLUMN phase_timings_json VARCHAR(1024)");
                        ManagedSchema.validate(extSource);
                    }

                    // Any present phase_timings_json column with wrong width/nullability must still be rejected.
                    if (hasTurnCol) {
                        extJdbc.execute("ALTER TABLE ma_turn MODIFY COLUMN phase_timings_json VARCHAR(256)");
                        assertThatThrownBy(() -> ManagedSchema.validate(extSource, disabledValidation))
                                .isInstanceOf(IllegalStateException.class)
                                .rootCause()
                                .hasMessageContaining("Managed schema identity width differs: ma_turn.phase_timings_json");
                        extJdbc.execute("ALTER TABLE ma_turn MODIFY COLUMN phase_timings_json VARCHAR(1024)");
                    }
                    if (hasToolCol) {
                        extJdbc.execute("ALTER TABLE ma_tool_execution MODIFY COLUMN phase_timings_json VARCHAR(1024) NOT NULL");
                        assertThatThrownBy(() -> ManagedSchema.validate(extSource, disabledValidation))
                                .isInstanceOf(IllegalStateException.class)
                                .rootCause()
                                .hasMessageContaining("Managed schema column nullability differs: ma_tool_execution.phase_timings_json");
                        extJdbc.execute("ALTER TABLE ma_tool_execution MODIFY COLUMN phase_timings_json VARCHAR(1024) NULL");
                    }

                    // Unrelated schema mismatches remain rejected in disabled mode.
                    extJdbc.execute("ALTER TABLE ma_turn DROP COLUMN traceparent");
                    assertThatThrownBy(() -> ManagedSchema.validate(extSource, disabledValidation))
                            .isInstanceOf(IllegalStateException.class)
                            .rootCause()
                            .hasMessageContaining("Managed schema column is missing: ma_turn.traceparent");
                }
            }
        }
    }

    @Test
    void disablingPersistenceOnFlywayManagedMysqlPreservesV7HistoryAndExistingData() {
        AgentTurnPhaseTimings enabledTurns = new AgentTurnPhaseTimings(jdbc, true);
        JdbcToolExecutionRepository enabledTools = prepareToolExecution("exec-keep", "call-keep");
        enabledTurns.mergeTurnPhaseTimings(TENANT, SESSION, "turn",
                new TurnPhaseTimings(12L, 34L, 56L, null, 1));
        enabledTools.mergePhaseTimings("exec-keep", new ToolPhaseTimings(15L, 25L, 35L, 45L));
        jdbc.update("UPDATE ma_turn SET traceparent = ? WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                TRACE_PARENT, TENANT, SESSION, "turn");
        jdbc.update("UPDATE ma_tool_execution SET traceparent = ? WHERE execution_call_id = ?",
                TRACE_PARENT, "exec-keep");

        // Disabled mode ignores writes and returns phaseTimings=null while keeping traceId and DB rows intact.
        AgentTurnPhaseTimings disabledTurns = new AgentTurnPhaseTimings(jdbc, false);
        JdbcToolExecutionRepository disabledTools = new JdbcToolExecutionRepository(source, false);
        disabledTurns.mergeTurnPhaseTimings(TENANT, SESSION, "turn",
                new TurnPhaseTimings(999L, 999L, 999L, 999L, 9));
        disabledTools.mergePhaseTimings("exec-keep", new ToolPhaseTimings(999L, 999L, 999L, 999L));

        TurnPhaseDiagnostics turnDiag = disabledTurns.findTurnPhaseDiagnostics(TENANT, SESSION, "turn")
                .orElseThrow();
        assertThat(turnDiag.phaseTimings()).isNull();
        assertThat(turnDiag.traceId()).isEqualTo("0123456789abcdef0123456789abcdef");

        ToolExecutionPhaseDiagnostics toolDiag = disabledTools.findPhaseDiagnostics("exec-keep")
                .orElseThrow();
        assertThat(toolDiag.phaseTimings()).isNull();
        assertThat(toolDiag.traceId()).isEqualTo("0123456789abcdef0123456789abcdef");

        // Flyway history (V1..V7) and pre-existing persisted timings remain untouched.
        assertThat(jdbc.queryForList(
                "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                String.class)).containsExactly("1", "2", "3", "4", "5", "6", "7");
        assertThat(enabledTurns.findTurnPhaseDiagnostics(TENANT, SESSION, "turn")
                .orElseThrow().phaseTimings())
                .isEqualTo(new TurnPhaseTimings(12L, 34L, 56L, null, 1));
        assertThat(enabledTools.findPhaseDiagnostics("exec-keep").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(15L, 25L, 35L, 45L));
    }

    private static void verifyDisabledMysqlQueriesWithoutColumns(DataSource extSource, JdbcTemplate extJdbc)
            throws Exception {
        ManagedAgentProperties disabledProps = new ManagedAgentProperties();
        disabledProps.getDiagnostics().setPhaseTimingsPersistenceEnabled(false);
        ManagedAgentStore store = new ManagedAgentStore(
                extJdbc, JSON, Clock.systemUTC(), events -> {},
                new JdbcManagedWorkspaceRegistry(extJdbc),
                disabledProps, mock(HarnessRules.class), null,
                new JdbcManagedSessionSkills(extJdbc, JSON, new RequestDigests(), null),
                null, null, null, null, null, null, null, null, null, null);
        var created = store.insertSessionCommand(
                TENANT, "actor", "create_session", "idem-mysql-nocol",
                "req-mysql-nocol", "qwen-code", null, "NoCol",
                List.of(Map.of("type", "text", "text", "hi")),
                "payload-mysql-nocol", null);
        extJdbc.update("UPDATE ma_turn SET traceparent = ? WHERE turn_id = ?",
                TRACE_PARENT, created.turnId());

        // Non-diagnostic Turn readers (findTurn, findLeasedTurn) work without phase_timings_json.
        assertThat(store.findTurn(TENANT, created.sessionId(), created.turnId())).isPresent();
        assertThat(store.findLeasedTurn(TENANT, created.sessionId(), created.turnId())).isPresent();
        store.mergeTurnPhaseTimings(TENANT, created.sessionId(), created.turnId(),
                new TurnPhaseTimings(10L, 20L, 30L, 40L, 2));
        TurnPhaseDiagnostics turnDiag = store.findTurnPhaseDiagnostics(
                TENANT, created.sessionId(), created.turnId()).orElseThrow();
        assertThat(turnDiag.phaseTimings()).isNull();
        assertThat(turnDiag.traceId()).isEqualTo("0123456789abcdef0123456789abcdef");
        assertThat(store.listTurnPhaseDiagnostics(TENANT, created.sessionId())).hasSize(1);

        // Non-diagnostic Tool readers and diagnostics work without phase_timings_json.
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(
                extSource, new AesGcmSecretProtector("test", new byte[32]));
        RuntimeBindingRecord binding = bindings.findOrCreate(new RuntimeProvisionRequest(
                new RuntimeScope(TENANT, "workspace", "1", "/workspace",
                        WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace"),
                null, "local-process", "storage-nocol"));
        JdbcToolExecutionRepository tools = new JdbcToolExecutionRepository(extSource, false);
        tools.findOrCreate(new ToolExecutionRecord(
                "exec-nocol", "idem-exec-nocol", binding.getBindingId(), binding.getGeneration(),
                created.sessionId(), "rt-nocol", created.turnId(), "call-nocol",
                "sha256:" + "a".repeat(64),
                Map.of("sessionId", "rt-nocol", "promptId", created.turnId(),
                        "callId", "call-nocol", "argsDigest", "sha256:" + "a".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));
        extJdbc.update("UPDATE ma_tool_execution SET traceparent = ? WHERE execution_call_id = ?",
                TRACE_PARENT, "exec-nocol");
        tools.mergePhaseTimings("exec-nocol", new ToolPhaseTimings(1L, 2L, 3L, 4L));
        ToolExecutionPhaseDiagnostics toolDiag = tools.findPhaseDiagnostics("exec-nocol").orElseThrow();
        assertThat(toolDiag.phaseTimings()).isNull();
        assertThat(toolDiag.traceId()).isEqualTo("0123456789abcdef0123456789abcdef");
        assertThat(tools.listPhaseDiagnosticsBySession(TENANT, created.sessionId())).hasSize(1);
        assertThat(tools.listPhaseDiagnosticsByToolCalls(TENANT, created.sessionId(), List.of("call-nocol")))
                .hasSize(1);
        try (Connection connection = extSource.getConnection()) {
            connection.setAutoCommit(false);
            assertThat(JdbcToolExecutionRepository.findHarnessExecutions(
                    connection, TENANT, created.sessionId())).hasSize(1);
            connection.rollback();
        }
    }

    private JdbcToolExecutionRepository prepareToolExecution(String executionCallId, String callId) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                + " storage_id, display_name, config_ref, policy_ref, state)"
                + " VALUES (?, 'workspace', 1, 'storage','Workspace','config','policy','ACTIVE')",
                TENANT);
        jdbc.update("UPDATE ma_session SET workspace_id = 'workspace', workspace_generation = 1,"
                + " workspace_storage_id = 'storage', cwd_relative = '.', context_config_ref = 'config',"
                + " context_revision = 1, workspace_config_ref = 'config', workspace_policy_ref = 'policy',"
                + " owner_actor_key = 'owner' WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(
                source, new AesGcmSecretProtector("test", new byte[32]));
        RuntimeBindingRecord binding = bindings.findOrCreate(new RuntimeProvisionRequest(
                new RuntimeScope(TENANT, "workspace", "1", "/workspace",
                        WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace"),
                null, "local-process", "storage-approval"));
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(source);
        executions.findOrCreate(new ToolExecutionRecord(
                executionCallId, "idem-" + executionCallId, binding.getBindingId(),
                binding.getGeneration(), SESSION, "rt-session", "turn", callId,
                "sha256:" + "e".repeat(64),
                Map.of("sessionId", "rt-session", "promptId", "turn", "callId", callId,
                        "argsDigest", "sha256:" + "e".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));
        return executions;
    }

    private void insertDecidedAction(String actionId, String functionCallId,
            long createdAt, long settledAt) {
        ObjectNode options = JSON.createObjectNode().put("functionCallId", functionCallId);
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain,"
                        + " record_id, revision, gmt_create, settled_at, record_kind, state, action_id,"
                        + " action_version, options_json, prompt_id)"
                        + " VALUES (?, 'workspace', ?, 'action', ?, 1, ?, ?, 'ACTION', 'decided', ?, 1, ?, 'turn')",
                TENANT, SESSION, actionId, createdAt, settledAt, actionId, options.toString());
    }
}
