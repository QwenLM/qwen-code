package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolExecutionPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnosticsPage;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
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

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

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
        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(13);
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
        assertThat(turns.findTurnPhaseDiagnosticsByPromptIds(TENANT, SESSION, List.of("prompt ")))
                .isEmpty();
        assertThat(turns.findTurnPhaseDiagnosticsByPromptIds(
                TENANT, SESSION, List.of("prompt", "prompt ")))
                .extracting(TurnPhaseDiagnostics::promptId)
                .containsExactly("prompt");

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
    void paginatesAndBatchReadsTurnPhaseDiagnosticsWithSqlPushdownOnMysql() {
        jdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,status,approval_mode,"
                        + "gmt_create,gmt_modified) VALUES ('tenant-b',?,'agent','ACTIVE','manual',0,0)",
                SESSION);
        insertTurn(TENANT, "turn-a", "prompt-a", 1000L);
        insertTurn(TENANT, "turn-b", "prompt-b", 2000L);
        insertTurn(TENANT, "turn-c", "prompt-c", 2000L);
        insertTurn(TENANT, "turn-d", "prompt-d", 2000L);
        insertTurn(TENANT, "turn-e", "prompt-e", 3000L);
        insertTurn("tenant-b", "turn-foreign", "prompt-foreign", 1500L);

        AgentTurnPhaseTimings turns = new AgentTurnPhaseTimings(jdbc);
        turns.mergeTurnPhaseTimings(TENANT, SESSION, "turn-a",
                new TurnPhaseTimings(11L, null, null, null, 1));
        turns.mergeTurnPhaseTimings(TENANT, SESSION, "turn-c",
                new TurnPhaseTimings(null, 22L, null, null, 1));
        turns.mergeTurnPhaseTimings(TENANT, SESSION, "turn-e",
                new TurnPhaseTimings(null, null, 33L, null, 1));

        // Page 1: initial turn (gmt_create=0) + turn-a (1000) + turn-b (2000)
        TurnPhaseDiagnosticsPage page1 =
                turns.listTurnPhaseDiagnosticsPage(TENANT, SESSION, null, 3).orElseThrow();
        assertThat(page1.hasMore()).isTrue();
        assertThat(page1.items()).extracting(TurnPhaseDiagnostics::turnId)
                .containsExactly("turn", "turn-a", "turn-b");

        // Page 2: continues cleanly across same-millisecond turns (turn-c, turn-d) and turn-e.
        TurnPhaseDiagnosticsPage page2 =
                turns.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "turn-b", 2).orElseThrow();
        assertThat(page2.hasMore()).isTrue();
        assertThat(page2.items()).extracting(TurnPhaseDiagnostics::turnId)
                .containsExactly("turn-c", "turn-d");

        TurnPhaseDiagnosticsPage page3 =
                turns.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "turn-d", 2).orElseThrow();
        assertThat(page3.hasMore()).isFalse();
        assertThat(page3.items()).extracting(TurnPhaseDiagnostics::turnId)
                .containsExactly("turn-e");

        // Anchor at the final turn yields an empty page with hasMore=false.
        TurnPhaseDiagnosticsPage afterLast =
                turns.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "turn-e", 2).orElseThrow();
        assertThat(afterLast.hasMore()).isFalse();
        assertThat(afterLast.items()).isEmpty();

        // Missing anchor, cross-tenant anchor, and trailing-space anchor (MySQL PAD SPACE guard)
        // must all return empty Optional so the service fails closed with 400 invalid_cursor.
        assertThat(turns.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "missing", 2)).isEmpty();
        assertThat(turns.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "turn-foreign", 2)).isEmpty();
        assertThat(turns.listTurnPhaseDiagnosticsPage(TENANT, SESSION, "turn-a ", 2)).isEmpty();
        assertThat(turns.findTurnPhaseDiagnostics(TENANT, SESSION, "turn-a ")).isEmpty();

        // Batch IN pushdown preserves (gmt_create ASC, turn_id ASC), isolates tenants, and ignores
        // trailing-space PAD SPACE collisions (including across >200-item chunk boundaries).
        List<TurnPhaseDiagnostics> batch = turns.findTurnPhaseDiagnosticsByTurnIds(
                TENANT, SESSION,
                List.of("turn-e", "turn-c", "turn-a ", "turn-foreign", "turn-a", "missing"));
        assertThat(batch).extracting(TurnPhaseDiagnostics::turnId)
                .containsExactly("turn-a", "turn-c", "turn-e");
        assertThat(turns.findTurnPhaseDiagnosticsByTurnIds(
                TENANT, SESSION, List.of("turn-a "))).isEmpty();

        List<String> crossChunkWithPadCollision = new ArrayList<>();
        crossChunkWithPadCollision.add("turn-a");
        for (int i = 0; i < 205; i++) {
            crossChunkWithPadCollision.add("turn-pad-filler-" + i);
        }
        crossChunkWithPadCollision.add("turn-a ");
        assertThat(turns.findTurnPhaseDiagnosticsByTurnIds(TENANT, SESSION, crossChunkWithPadCollision))
                .extracting(TurnPhaseDiagnostics::turnId)
                .containsExactly("turn-a");

        // promptIds path applies the same SQL IN pushdown and PAD-SPACE guards, including across
        // >200-item chunk boundaries where exact id and trailing-space variant land in separate chunks.
        assertThat(turns.findTurnPhaseDiagnosticsByPromptIds(TENANT, SESSION, List.of("prompt-a ")))
                .isEmpty();
        List<String> crossChunkPromptIdsWithPadCollision = new ArrayList<>();
        crossChunkPromptIdsWithPadCollision.add("prompt-a");
        for (int i = 0; i < 205; i++) {
            crossChunkPromptIdsWithPadCollision.add("prompt-pad-filler-" + i);
        }
        crossChunkPromptIdsWithPadCollision.add("prompt-a ");
        assertThat(turns.findTurnPhaseDiagnosticsByPromptIds(
                TENANT, SESSION, crossChunkPromptIdsWithPadCollision))
                .extracting(TurnPhaseDiagnostics::promptId)
                .containsExactly("prompt-a");

        // Confirm MySQL query planner resolves the existing ma_turn indexes with zero DDL changes.
        List<Map<String, Object>> pagePlan = jdbc.queryForList(
                "EXPLAIN SELECT turn_id, prompt_id, phase_timings_json, traceparent FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND (gmt_create > ? OR (gmt_create = ? AND turn_id > ?))"
                        + " ORDER BY gmt_create ASC, turn_id ASC LIMIT ?",
                TENANT, SESSION, 2000L, 2000L, "turn-b", 3);
        assertThat(pagePlan).hasSize(1);
        assertThat(String.valueOf(pagePlan.getFirst().get("possible_keys")))
                .contains("idx_ma_turn_session_created");

        List<Map<String, Object>> batchPlan = jdbc.queryForList(
                "EXPLAIN SELECT gmt_create, turn_id, prompt_id, phase_timings_json, traceparent"
                        + " FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " AND turn_id IN (?, ?) ORDER BY gmt_create ASC, turn_id ASC",
                TENANT, SESSION, "turn-a", "turn-e");
        assertThat(batchPlan).hasSize(1);
        assertThat(String.valueOf(batchPlan.getFirst().get("possible_keys")))
                .contains("uk_ma_turn_business_key");
    }

    private void insertTurn(String tenantId, String turnId, String promptId, long createdAt) {
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,"
                        + "payload_digest,status,gmt_create,gmt_modified,version)"
                        + " VALUES (?,?,?,?,'[]','sha256:" + "a".repeat(64)
                        + "','COMPLETED',?,?,1)",
                tenantId, SESSION, turnId, promptId, createdAt, createdAt);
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
