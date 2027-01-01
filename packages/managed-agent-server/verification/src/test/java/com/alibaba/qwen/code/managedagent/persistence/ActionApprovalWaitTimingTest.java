package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolExecutionPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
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
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Verifies {@link ActionApprovalWaitTiming} enforces tenant isolation, ignores backward clock
 * skew, merges {@code approvalWaitMs} into already-persisted {@code ma_tool_execution} rows
 * without disturbing existing broker timings, and never overwrites the first recorded value.
 */
class ActionApprovalWaitTimingTest {
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final AesGcmSecretProtector PROTECTOR =
            new AesGcmSecretProtector("test", new byte[32]);

    @Test
    void mergesApprovalWaitWithTenantIsolationNoClockSkewFabricationAndFirstWriteWins() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:action-approval-wait-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        JdbcToolExecutionRepository repo = new JdbcToolExecutionRepository(source);

        RuntimeScope scope = new RuntimeScope("tenant-act", "ws-act", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        RuntimeBindingRecord binding = bindings.findOrCreate(
                new RuntimeProvisionRequest(scope, null, "local-process", "storage-act"));

        ToolExecutionRecord created = repo.findOrCreate(new ToolExecutionRecord(
                "exec-act-1", "idem-act-1", binding.getBindingId(), binding.getGeneration(),
                "sess-act-1", "rt-sess-act-1", "prompt-act-1", "call-act-1",
                "sha256:" + "d".repeat(64),
                Map.of("sessionId", "rt-sess-act-1", "promptId", "prompt-act-1",
                        "callId", "call-act-1", "argsDigest", "sha256:" + "d".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));
        repo.mergePhaseTimings(created.getExecutionCallId(),
                new ToolPhaseTimings(null, 15L, null, null));

        ObjectNode options = MAPPER.createObjectNode()
                .put("turnId", "prompt-act-1")
                .put("functionCallId", "call-act-1")
                .put("createdAt", 2000L);

        // Cross-tenant Action must not update tenant-act's execution row.
        ObjectNode validEvent = MAPPER.createObjectNode().put("occurredAt", 2650L);
        ActionApprovalWaitTiming.recordDecidedApprovalWait(
                jdbc, "other-tenant", "sess-act-1", options, validEvent);
        assertThat(repo.findPhaseDiagnostics("exec-act-1").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(null, 15L, null, null));

        // Backward clock skew (occurredAt < createdAt) must not fabricate approvalWaitMs=0.
        ObjectNode skewedEvent = MAPPER.createObjectNode().put("occurredAt", 1500L);
        ActionApprovalWaitTiming.recordDecidedApprovalWait(
                jdbc, "tenant-act", "sess-act-1", options, skewedEvent);
        assertThat(repo.findPhaseDiagnostics("exec-act-1").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(null, 15L, null, null));

        // Negative createdAt must be ignored even when occurredAt is non-negative.
        ObjectNode negativeCreatedOptions = MAPPER.createObjectNode()
                .put("turnId", "prompt-act-1")
                .put("functionCallId", "call-act-1")
                .put("createdAt", -500L);
        ActionApprovalWaitTiming.recordDecidedApprovalWait(
                jdbc, "tenant-act", "sess-act-1", negativeCreatedOptions,
                MAPPER.createObjectNode().put("occurredAt", 100L));
        assertThat(repo.findPhaseDiagnostics("exec-act-1").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(null, 15L, null, null));

        // Matching tenant merges approvalWaitMs while keeping previously recorded runtimeWaitMs.
        ActionApprovalWaitTiming.recordDecidedApprovalWait(
                jdbc, "tenant-act", "sess-act-1", options, validEvent);
        assertThat(repo.findPhaseDiagnostics("exec-act-1").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(650L, 15L, null, null));

        // Replay with a later occurredAt must never overwrite the first recorded approvalWaitMs.
        ObjectNode replayEvent = MAPPER.createObjectNode().put("occurredAt", 9999L);
        ActionApprovalWaitTiming.recordDecidedApprovalWait(
                jdbc, "tenant-act", "sess-act-1", options, replayEvent);
        ToolExecutionPhaseDiagnostics afterReplay =
                repo.findPhaseDiagnostics("exec-act-1").orElseThrow();
        assertThat(afterReplay.phaseTimings())
                .isEqualTo(new ToolPhaseTimings(650L, 15L, null, null));
    }

    @Test
    void mergePhaseTimingsBackfillsApprovalWaitFromSettledActionWithoutOverwritingIt() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:tool-approval-backfill-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        JdbcToolExecutionRepository repo = new JdbcToolExecutionRepository(source);
        RuntimeScope scope = new RuntimeScope("tenant-bf", "ws-bf", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        RuntimeBindingRecord binding = bindings.findOrCreate(
                new RuntimeProvisionRequest(scope, null, "local-process", "storage-bf"));
        repo.findOrCreate(new ToolExecutionRecord(
                "exec-bf-1", "idem-bf-1", binding.getBindingId(), binding.getGeneration(),
                "sess-bf-1", "rt-bf-1", "prompt-bf-1", "call-bf-1",
                "sha256:" + "f".repeat(64),
                Map.of("sessionId", "rt-bf-1", "promptId", "prompt-bf-1",
                        "callId", "call-bf-1", "argsDigest", "sha256:" + "f".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));
        ObjectNode options = MAPPER.createObjectNode().put("turnId", "prompt-bf-1")
                .put("functionCallId", "call-bf-1").put("createdAt", 2000L);
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain,"
                        + " record_id, revision, gmt_create, settled_at, record_kind, state,"
                        + " action_id, action_version, options_json, prompt_id)"
                        + " VALUES (?, 'ws-bf', 'sess-bf-1', 'action', ?, 1, 2000, 2875, 'ACTION',"
                        + " 'decided', ?, 1, ?, 'prompt-bf-1')",
                "tenant-bf", "tool_approval_" + "a".repeat(32), "tool_approval_" + "a".repeat(32),
                options.toString());

        repo.mergePhaseTimings("exec-bf-1", new ToolPhaseTimings(null, 7L, null, null));
        assertThat(repo.findPhaseDiagnostics("exec-bf-1").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(875L, 7L, null, null));

        // Later merge (with a newer settled action) must keep the first backfilled value.
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain,"
                        + " record_id, revision, gmt_create, settled_at, record_kind, state,"
                        + " action_id, action_version, options_json, prompt_id)"
                        + " VALUES (?, 'ws-bf', 'sess-bf-1', 'action', ?, 1, 3000, 5000, 'ACTION',"
                        + " 'decided', ?, 1, ?, 'prompt-bf-1')",
                "tenant-bf", "tool_approval_" + "b".repeat(32), "tool_approval_" + "b".repeat(32),
                MAPPER.createObjectNode().put("turnId", "prompt-bf-1")
                        .put("functionCallId", "call-bf-1").put("createdAt", 3000L).toString());
        repo.mergePhaseTimings("exec-bf-1", new ToolPhaseTimings(null, 9L, null, null));
        assertThat(repo.findPhaseDiagnostics("exec-bf-1").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(875L, 9L, null, null));
    }

    @Test
    void mergePhaseTimingsIgnoresNegativeTimestampsWhenBackfillingApprovalWait() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:tool-approval-negative-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        JdbcToolExecutionRepository repo = new JdbcToolExecutionRepository(source);
        RuntimeScope scope = new RuntimeScope("tenant-neg", "ws-neg", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        RuntimeBindingRecord binding = bindings.findOrCreate(
                new RuntimeProvisionRequest(scope, null, "local-process", "storage-neg"));
        repo.findOrCreate(new ToolExecutionRecord(
                "exec-neg-1", "idem-neg-1", binding.getBindingId(), binding.getGeneration(),
                "sess-neg-1", "rt-neg-1", "prompt-neg-1", "call-neg-1",
                "sha256:" + "f".repeat(64),
                Map.of("sessionId", "rt-neg-1", "promptId", "prompt-neg-1",
                        "callId", "call-neg-1", "argsDigest", "sha256:" + "f".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));
        ObjectNode options = MAPPER.createObjectNode().put("turnId", "prompt-neg-1")
                .put("functionCallId", "call-neg-1").put("createdAt", -500L);
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain,"
                        + " record_id, revision, gmt_create, settled_at, record_kind, state,"
                        + " action_id, action_version, options_json, prompt_id)"
                        + " VALUES (?, 'ws-neg', 'sess-neg-1', 'action', ?, 1, -500, 100, 'ACTION',"
                        + " 'decided', ?, 1, ?, 'prompt-neg-1')",
                "tenant-neg", "tool_approval_" + "c".repeat(32), "tool_approval_" + "c".repeat(32),
                options.toString());

        repo.mergePhaseTimings("exec-neg-1", new ToolPhaseTimings(null, 7L, null, null));
        assertThat(repo.findPhaseDiagnostics("exec-neg-1").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(null, 7L, null, null));

        repo.findOrCreate(new ToolExecutionRecord(
                "exec-neg-2", "idem-neg-2", binding.getBindingId(), binding.getGeneration(),
                "sess-neg-2", "rt-neg-2", "prompt-neg-2", "call-neg-2",
                "sha256:" + "f".repeat(64),
                Map.of("sessionId", "rt-neg-2", "promptId", "prompt-neg-2",
                        "callId", "call-neg-2", "argsDigest", "sha256:" + "f".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));
        ObjectNode backwardOptions = MAPPER.createObjectNode().put("turnId", "prompt-neg-2")
                .put("functionCallId", "call-neg-2").put("createdAt", 3000L);
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain,"
                        + " record_id, revision, gmt_create, settled_at, record_kind, state,"
                        + " action_id, action_version, options_json, prompt_id)"
                        + " VALUES (?, 'ws-neg', 'sess-neg-2', 'action', ?, 1, 3000, 2000, 'ACTION',"
                        + " 'decided', ?, 1, ?, 'prompt-neg-2')",
                "tenant-neg", "tool_approval_" + "d".repeat(32), "tool_approval_" + "d".repeat(32),
                backwardOptions.toString());
        repo.mergePhaseTimings("exec-neg-2", new ToolPhaseTimings(null, 8L, null, null));
        assertThat(repo.findPhaseDiagnostics("exec-neg-2").orElseThrow().phaseTimings())
                .isEqualTo(new ToolPhaseTimings(null, 8L, null, null));
    }
}
