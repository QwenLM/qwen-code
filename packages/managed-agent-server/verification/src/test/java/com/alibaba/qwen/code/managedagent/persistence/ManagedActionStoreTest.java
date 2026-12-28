package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Pins the admission stage written when an ACTION_RESPONSE operation
 * completes (a completion the Harness answered is harness_confirmed; one
 * the retry budget terminated without an answer stays java_durable), and
 * the replay re-admission arms of a terminally failed delivery (issue
 * #13182 finding 3): resurrect while the Action still waits, heal when the
 * projection shows this response's own decision committed, and the mutable
 * gates that keep a stale failure replaying.
 */
class ManagedActionStoreTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private static final String ACTION = "tool_approval_" + "a".repeat(32);
    private ConsolidatedStoreFixture fixture;
    private JdbcTemplate jdbc;
    private StoreLockTrace trace;
    private JdbcManagedActionStore actions;
    private AgentStateStore agents;
    private TransactionTemplate transactions;

    @BeforeEach
    void initialize() throws Exception {
        fixture = ConsolidatedStoreFixture.open("action_store");
        var source = new StoreLockTrace(fixture.source());
        trace = source;
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transactions = new TransactionTemplate(
                new DataSourceTransactionManager(source));
        jdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,status,approval_mode,gmt_create,gmt_modified)"
                + " VALUES (?,?,'agent','ACTIVE','manual',0,0)", TENANT, SESSION);
        agents = mock(AgentStateStore.class);
        when(agents.findOperation(anyString(), anyString(), anyString())).thenAnswer(call -> jdbc.query(
                "SELECT * FROM ma_operation WHERE tenant_id=? AND session_id=? AND operation_id=? AND operation_kind='ACTION_RESPONSE'",
                (row, n) -> new OperationRecord(row.getString("tenant_id"), row.getString("session_id"), row.getString("operation_id"),
                        OperationKind.ACTION_RESPONSE, row.getString("request_digest"), row.getString("state"), row.getString("admission_stage"),
                        row.getString("delivery_state"), row.getString("session_status_before"), row.getString("receipt_id"),
                        row.getString("claim_owner"), row.getLong("claim_generation"), row.getInt("attempt_count"),
                        row.getString("failure_code"), row.getInt("lifecycle_protocol_version")),
                call.getArgument(0), call.getArgument(1), call.getArgument(2)).stream().findFirst());
        when(agents.hasExecutionRegistryFacts(anyString(), anyString())).thenReturn(true);
        actions = new JdbcManagedActionStore(jdbc, agents);
    }

    @AfterEach
    void closeFixture() {
        if (fixture != null) {
            fixture.close();
        }
    }

    @ParameterizedTest
    @CsvSource({
        "decided, allow, false, COMPLETED,",
        "decided, allow, true, COMPLETED,",
        "decided, deny, false, FAILED, action_already_resolved",
        "expired, allow, true, FAILED, action_expired",
        "cancelled, allow, false, FAILED, action_cancelled"
    })
    void settlesEndedResponsesWithOneRead(String state, String decision, boolean leased,
            String expectedState, String expectedFailure) {
        project("requested", null, 1, 1000);
        String operationId = admit("settle", "digest", response("allow"), 10).operation().operationId();
        if (leased) {
            lease(operationId);
        }
        project(state, "decided".equals(state) ? response(decision) : null, 2, 1000);
        String decisionReceipt = actions.find(TENANT, SESSION, ACTION).orElseThrow().decisionReceiptId();
        trace.clear();

        actions.settleEndedResponses(20);

        assertThat(trace.events()).filteredOn(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED
                && event.sql().startsWith("select ")).hasSize(1);
        assertThat(stringColumn("state", operationId)).isEqualTo(expectedState);
        assertThat(stringColumn("failure_code", operationId)).isEqualTo(expectedFailure);
        assertThat(stringColumn("decision_receipt_id", operationId))
                .isEqualTo("COMPLETED".equals(expectedState) ? decisionReceipt : null);
        assertThat(stringColumn("admission_stage", operationId)).isEqualTo("HARNESS_CONFIRMED");
        assertThat(stringColumn("delivery_state", operationId)).isEqualTo("CONFIRMED");
        assertThat(stringColumn("claim_owner", operationId)).isNull();
        String receipt = stringColumn("receipt_id", operationId);
        assertThat(receipt).isNotBlank();
        trace.clear();

        actions.settleEndedResponses(30);

        assertThat(trace.events()).noneMatch(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED
                && event.sql().startsWith("update "));
        assertThat(stringColumn("receipt_id", operationId)).isEqualTo(receipt);
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void decidedActionFillsSettledAtAndMergesApprovalWaitOnlyWhenPhaseTimingsPersist(boolean persist) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getDiagnostics().setPhaseTimingsPersistenceEnabled(persist);
        actions.configureDiagnostics(properties);
        bindWorkspace();
        JdbcRuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(
                fixture.source(), new AesGcmSecretProtector("test", new byte[32]));
        RuntimeScope scope = new RuntimeScope(TENANT, "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        RuntimeBindingRecord binding = bindings.findOrCreate(
                new RuntimeProvisionRequest(scope, null, "local-process", "storage-approval"));
        JdbcToolExecutionRepository executions = new JdbcToolExecutionRepository(fixture.source());
        executions.findOrCreate(new ToolExecutionRecord(
                "exec-approval", "idem-approval", binding.getBindingId(), binding.getGeneration(),
                SESSION, "rt-session", "turn", "call", "sha256:" + "e".repeat(64),
                Map.of("sessionId", "rt-session", "promptId", "turn", "callId", "call",
                        "argsDigest", "sha256:" + "e".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null));

        ObjectNode options = JSON.createObjectNode().put("v", 3).put("requestId", ACTION)
                .put("turnId", "turn").put("functionCallId", "call").put("toolName", "write_file")
                .put("policyRevision", "hosted-tool-approval/1").put("inputRevision", 1)
                .put("createdAt", 1000).put("expiresAt", 100_000);
        options.putArray("options").addObject().put("id", "allow").put("label", "Allow");
        options.withArray("options").addObject().put("id", "deny").put("label", "Deny");

        trace.clear();
        project("requested", null, 1, options);
        assertThat(jdbc.queryForObject("SELECT settled_at FROM ma_session_record"
                + " WHERE tenant_id=? AND session_id=? AND record_kind='ACTION' AND action_id=?",
                Long.class, TENANT, SESSION, ACTION)).isNull();

        project("decided", response("allow"), 2500, options);

        assertThat(jdbc.queryForObject("SELECT settled_at FROM ma_session_record"
                + " WHERE tenant_id=? AND session_id=? AND record_kind='ACTION' AND action_id=?",
                Long.class, TENANT, SESSION, ACTION)).isEqualTo(2500L);
        assertThat(executions.findPhaseDiagnostics("exec-approval").orElseThrow().phaseTimings())
                .isEqualTo(persist ? new ToolPhaseTimings(1500L, null, null, null) : null);
        assertThat(trace.events()).filteredOn(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED
                && event.sql().contains("phase_timings_json")).hasSize(persist ? 2 : 0);
    }

    @Test
    void doesNotSettleARequestedAction() {
        project("requested", null, 1, 1000);
        String operationId = admit("settle", "digest", response("allow"), 10).operation().operationId();

        actions.settleEndedResponses(20);

        assertThat(stringColumn("state", operationId)).isEqualTo("PENDING");
        assertThat(stringColumn("delivery_state", operationId)).isEqualTo("PENDING");
        assertThat(stringColumn("receipt_id", operationId)).isNull();
    }

    @Test
    void admittingADecisionUnparksTheSessionsActionTurns() {
        project("requested", null, 1, 1000);
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                        + "status,error_code,retry_after,gmt_create,gmt_modified)"
                        + " VALUES (?,?,'turn','prompt','[]','digest','RUNNING',?,1234,0,0)",
                TENANT, SESSION, TurnExecutionStore.HARNESS_ACTION_PARKED);

        admit("decision", "digest", response("allow"), 10);

        var turn = jdbc.queryForMap("SELECT error_code, retry_after FROM ma_turn"
                + " WHERE tenant_id=? AND session_id=? AND turn_id=?", TENANT, SESSION, "turn");
        assertThat(turn.get("error_code")).isNull();
        assertThat(turn.get("retry_after")).isNull();
    }

    // The Action park guard finds a Turn's requested Action by this column.
    @Test
    void projectsTheActionPromptIdentity() {
        project("requested", null, 1, 1000);

        assertThat(jdbc.queryForMap("SELECT prompt_id FROM ma_session_record WHERE tenant_id=?"
                + " AND session_id=? AND record_kind='ACTION' AND action_id=?", TENANT, SESSION, ACTION)
                .get("prompt_id")).isEqualTo("turn");
    }

    @Test
    void doesNotOverwriteAResponseConfirmedAfterCandidateSelection() {
        project("requested", null, 1, 1000);
        String operationId = admit("settle", "digest", response("allow"), 10).operation().operationId();
        project("decided", response("allow"), 2, 1000);
        var racing = new ManagedSchemaJdbcTemplate(fixture.source()) {
            @Override
            public <T> java.util.List<T> query(String sql, org.springframework.jdbc.core.RowMapper<T> mapper) {
                var rows = super.query(sql, mapper);
                jdbc.update("UPDATE ma_operation SET state = 'COMPLETED', delivery_state = 'CONFIRMED',"
                                + " receipt_id = 'concurrent-receipt' WHERE tenant_id = ? AND session_id = ?"
                                + " AND operation_id = ?", TENANT, SESSION, operationId);
                return rows;
            }
        };

        new JdbcManagedActionStore(racing, agents).settleEndedResponses(20);

        assertThat(stringColumn("receipt_id", operationId)).isEqualTo("concurrent-receipt");
    }

    @Test
    void anUnansweredCompletionStaysJavaDurable() {
        project("requested", null, 1, 1000);
        var admitted = admit("idem", "digest", response("allow"), 10);
        lease(admitted.operation().operationId());
        OperationRecord op = operation(admitted.operation().operationId());

        actions.complete(op, "owner", "action_response_delivery_failed", null, false, 20);

        // The fixture leases RUNNING/JAVA_DURABLE, so the stage assertion
        // alone cannot tell a write apart from a no-op; only complete()
        // writes FAILED.
        assertThat(stringColumn("state", op.operationId())).isEqualTo("FAILED");
        assertThat(stringColumn("admission_stage", op.operationId())).isEqualTo("JAVA_DURABLE");
    }

    @Test
    void anAnsweredCompletionIsHarnessConfirmed() {
        project("requested", null, 1, 1000);
        var admitted = admit("idem", "digest", response("allow"), 10);
        lease(admitted.operation().operationId());

        actions.complete(operation(admitted.operation().operationId()), "owner", null, "rcpt-1", true, 20);

        assertThat(stringColumn("admission_stage", admitted.operation().operationId()))
                .isEqualTo("HARNESS_CONFIRMED");
    }

    @Test
    void anAnsweredFailureIsStillHarnessConfirmed() {
        project("requested", null, 1, 1000);
        var admitted = admit("idem", "digest", response("allow"), 10);
        lease(admitted.operation().operationId());

        // The 400 arm: the Harness answered with a definitive refusal.
        actions.complete(operation(admitted.operation().operationId()), "owner",
                "invalid_action_response", null, true, 20);

        assertThat(stringColumn("state", admitted.operation().operationId())).isEqualTo("FAILED");
        assertThat(stringColumn("admission_stage", admitted.operation().operationId()))
                .isEqualTo("HARNESS_CONFIRMED");
    }

    // A delivery that failed past its retry budget is not the end of the
    // answer: while the Action still waits, the caller's retried click
    // replays the same key and digest and must re-admit the delivery on the
    // same operation row instead of returning the stale failure receipt
    // forever (issue #13182 finding 3, review).
    @Test
    void aReplayedFailedResponseIsReadmittedWhileTheActionIsStillRequested() {
        project("requested", null, 1, 1000);
        var admitted = admit("idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        // The first delivery of the answer failed past its retry budget,
        // with the budget-exempt watermark left over from answered attempts.
        markFailed(operationId, "action_response_delivery_failed", 10, 7);
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                        + "status,error_code,retry_after,gmt_create,gmt_modified)"
                        + " VALUES (?,?,'turn','prompt','[]','digest','RUNNING',?,1234,0,0)",
                TENANT, SESSION, TurnExecutionStore.HARNESS_ACTION_PARKED);

        var replayed = admit("idem", "digest", response("allow"), 20);

        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.operation().operationId()).isEqualTo(operationId);
        assertThat(replayed.operation().state()).isEqualTo("PENDING");
        assertThat(replayed.operation().deliveryState()).isEqualTo("PENDING");
        assertThat(intColumn("attempt_count", operationId)).isZero();
        // The watermark resets with the attempt count: the re-admitted
        // delivery is a fresh answer whose budget must be able to terminate
        // (review round 7, R7-3).
        assertThat(intColumn("budget_exempt_attempt", operationId)).isZero();
        assertThat(stringColumn("receipt_id", operationId)).isNull();
        assertThat(stringColumn("failure_code", operationId)).isNull();
        var turn = jdbc.queryForMap("SELECT error_code, retry_after FROM ma_turn"
                + " WHERE tenant_id=? AND session_id=? AND turn_id=?", TENANT, SESSION, "turn");
        assertThat(turn.get("error_code")).isNull();
        assertThat(turn.get("retry_after")).isNull();
        // The re-admitted row is deliverable again — no recovery path could
        // see the FAILED/CONFIRMED row.
        assertThat(actions.deliverable(Long.MAX_VALUE))
                .anySatisfy(target -> assertThat(target.operationId()).isEqualTo(operationId));
    }

    @Test
    void requestedActionsProjectOnlyTerminalResponseFailureCodes() {
        project("requested", null, 1, 1000);
        assertThat(actions.find(TENANT, SESSION, ACTION).orElseThrow().responseFailureCode()).isNull();
        assertThat(actions.list(TENANT, SESSION, null, null, 10))
                .singleElement()
                .extracting(action -> action.responseFailureCode())
                .isNull();

        var admitted = admit("idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        assertThat(actions.find(TENANT, SESSION, ACTION).orElseThrow().responseFailureCode()).isNull();
        lease(operationId);
        assertThat(actions.find(TENANT, SESSION, ACTION).orElseThrow().responseFailureCode()).isNull();

        markFailed(operationId, "action_response_delivery_failed", 10, 0);
        assertThat(actions.find(TENANT, SESSION, ACTION).orElseThrow().responseFailureCode())
                .isEqualTo("action_response_delivery_failed");
        assertThat(actions.list(TENANT, SESSION, null, null, 10))
                .singleElement()
                .extracting(action -> action.responseFailureCode())
                .isEqualTo("action_response_delivery_failed");
        jdbc.update("UPDATE ma_session SET is_publication_retention_registered = 1"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        assertThat(actions.listWithChildren(TENANT, SESSION, null, null, null, 10))
                .singleElement()
                .extracting(row -> row.action().responseFailureCode())
                .isEqualTo("action_response_delivery_failed");

        // Re-admission clears the terminal failure while the retried delivery settles.
        admit("idem", "digest", response("allow"), 20);
        assertThat(actions.find(TENANT, SESSION, ACTION).orElseThrow().responseFailureCode()).isNull();
        assertThat(actions.list(TENANT, SESSION, null, null, 10))
                .singleElement()
                .extracting(action -> action.responseFailureCode())
                .isNull();

        markFailed(operationId, "action_response_decision_expired", 1, 1);
        assertThat(actions.find(TENANT, SESSION, ACTION).orElseThrow().responseFailureCode())
                .isEqualTo("action_response_decision_expired");
        assertThat(actions.list(TENANT, SESSION, null, null, 10))
                .singleElement()
                .extracting(action -> action.responseFailureCode())
                .isEqualTo("action_response_decision_expired");

        project("decided", response("allow"), 2, 1000);
        assertThat(actions.find(TENANT, SESSION, ACTION).orElseThrow().responseFailureCode()).isNull();
    }

    // A migration fence on the Session's storage holds the resurrection
    // back: a fresh admission would refuse it 409 workspace_unavailable, so
    // the replay keeps returning the recorded terminal failure — and its
    // re-admissibility — until the fence lifts, instead of resurrecting a
    // delivery the migration needs quiesced (review round 7, R7-4).
    @Test
    void aReplayedFailedResponseIsNotReadmittedWhileTheStorageIsFenced() {
        bindWorkspace();
        project("requested", null, 1, 1000);
        var admitted = admitAs("owner", "idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        markFailed(operationId, "action_response_delivery_failed", 10, 0);
        // The resurrection arm's evidence that a new delivery must wait.
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, fence_operation_id) VALUES (?, ?, ?)",
                TENANT, "storage", "op-fence");

        var replayed = admitAs("owner", "idem", "digest", response("allow"), 20);

        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.operation().state()).isEqualTo("FAILED");
        assertThat(replayed.operation().failureCode()).isEqualTo("action_response_delivery_failed");
        assertThat(intColumn("attempt_count", operationId)).isEqualTo(10);
        assertThat(actions.deliverable(Long.MAX_VALUE)).isEmpty();
    }

    // A replay whose Action has expired must not resurrect the delivery
    // either: a fresh admission would refuse it 409 action_expired, and a
    // resurrected PENDING row could never complete — counted as an open
    // operation, it would wedge every later lifecycle command on the
    // Session (review round 3, R3-5).
    @Test
    void aReplayedFailedResponseIsNotReadmittedOnceTheActionExpired() {
        project("requested", null, 1, 1000);
        var admitted = admit("idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        markFailed(operationId, "action_response_delivery_failed", 10, 0);

        var replayed = admit("idem", "digest", response("allow"), 2000);

        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.operation().state()).isEqualTo("FAILED");
        assertThat(intColumn("attempt_count", operationId)).isEqualTo(10);
        assertThat(actions.deliverable(Long.MAX_VALUE)).isEmpty();
    }

    // The same replay against an Action that already ended must not re-open
    // the delivery: the recorded decision is final.
    @Test
    void aReplayedFailedResponseIsNotReadmittedOnceTheActionEnded() {
        project("requested", null, 1, 1000);
        var admitted = admit("idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        markFailed(operationId, "action_response_delivery_failed", 10, 0);
        // The Action ended with a different decision than this response.
        project("decided", response("deny"), 2, 1000);

        var replayed = admit("idem", "digest", response("allow"), 20);

        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.operation().state()).isEqualTo("FAILED");
        assertThat(intColumn("attempt_count", operationId)).isEqualTo(10);
        assertThat(actions.deliverable(Long.MAX_VALUE)).isEmpty();
    }

    // The one shape where the delivery actually succeeded and only Java's
    // record is wrong: the projection shows the Action decided with THIS
    // response's own decision digest. The replay settles the row in place —
    // COMPLETED with the decision receipt — instead of returning the stale
    // failure forever; the row is never resurrected to PENDING, so a second
    // vote stays impossible (review round 5, R3-5).
    @Test
    void aReplayedFailedResponseSettlesWhenTheActionDecidedWithThisResponse() {
        project("requested", null, 1, 1000);
        var admitted = admit("idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        markFailed(operationId, "action_response_delivery_failed", 10, 0);
        project("decided", response("allow"), 2, 1000);
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                        + "status,error_code,retry_after,gmt_create,gmt_modified)"
                        + " VALUES (?,?,'turn','prompt','[]','digest','RUNNING',?,9999,0,0)",
                TENANT, SESSION, TurnExecutionStore.HARNESS_ACTION_PARKED);

        var replayed = admit("idem", "digest", response("allow"), 20);

        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.operation().state()).isEqualTo("COMPLETED");
        assertThat(replayed.operation().admissionStage()).isEqualTo("HARNESS_CONFIRMED");
        assertThat(stringColumn("failure_code", operationId)).isNull();
        assertThat(stringColumn("receipt_id", operationId)).isNotNull().isNotEqualTo("rcpt-1");
        assertThat(stringColumn("decision_receipt_id", operationId))
                .isEqualTo(actions.find(TENANT, SESSION, ACTION).orElseThrow().decisionReceiptId());
        // The settled row stays out of the outbox: it is terminal, not
        // re-deliverable.
        assertThat(actions.deliverable(Long.MAX_VALUE)).isEmpty();
        var turn = jdbc.queryForMap("SELECT error_code, retry_after FROM ma_turn"
                + " WHERE tenant_id=? AND session_id=? AND turn_id=?", TENANT, SESSION, "turn");
        assertThat(turn.get("error_code")).isNull();
        assertThat(turn.get("retry_after")).isNull();
    }

    // The decision-expired terminal is the same durable lie the digest heal
    // already corrects for a delivery failure: the Harness committed the
    // decision before the Action's deadline ran out and only Java's record
    // is wrong, so the replay settles the row in place with the decision
    // receipt. The replay is past the deadline, which also pins that the
    // heal — never the resurrection — is what fires for this code
    // (review R2-4).
    @Test
    void aReplayedDecisionExpiredResponseSettlesWhenTheActionDecidedWithThisResponse() {
        project("requested", null, 1, 1000);
        var admitted = admit("idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        markFailed(operationId, "action_response_decision_expired", 10, 0);
        project("decided", response("allow"), 2, 1000);
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                        + "status,error_code,retry_after,gmt_create,gmt_modified)"
                        + " VALUES (?,?,'turn','prompt','[]','digest','RUNNING',?,9999,0,0)",
                TENANT, SESSION, TurnExecutionStore.HARNESS_ACTION_PARKED);

        var replayed = admit("idem", "digest", response("allow"), 2000);

        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.operation().state()).isEqualTo("COMPLETED");
        assertThat(replayed.operation().admissionStage()).isEqualTo("HARNESS_CONFIRMED");
        assertThat(stringColumn("failure_code", operationId)).isNull();
        assertThat(stringColumn("receipt_id", operationId)).isNotNull().isNotEqualTo("rcpt-1");
        assertThat(actions.deliverable(Long.MAX_VALUE)).isEmpty();
        var turn = jdbc.queryForMap("SELECT error_code, retry_after FROM ma_turn"
                + " WHERE tenant_id=? AND session_id=? AND turn_id=?", TENANT, SESSION, "turn");
        assertThat(turn.get("error_code")).isNull();
        assertThat(turn.get("retry_after")).isNull();
    }

    // The re-admission gate keeps the Session check: on a Session that no
    // longer accepts responses the replay returns the recorded failure
    // instead of re-admitting deliveries that can never land.
    @Test
    void aReplayedFailedResponseIsNotReadmittedOnAnInactiveSession() {
        project("requested", null, 1, 1000);
        var admitted = admit("idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        markFailed(operationId, "action_response_delivery_failed", 10, 0);
        jdbc.update("UPDATE ma_session SET status = 'CLOSING'"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);

        var replayed = admit("idem", "digest", response("allow"), 20);

        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.operation().state()).isEqualTo("FAILED");
        assertThat(intColumn("attempt_count", operationId)).isEqualTo(10);
        assertThat(actions.deliverable(Long.MAX_VALUE)).isEmpty();
    }

    // A FAILED the Harness itself produced is terminal for good: re-sending
    // the identical body would only repeat the refusal, so the replay keeps
    // returning the recorded row even while the Action is still requested.
    @Test
    void aDefinitiveHarnessRefusalIsNotReadmitted() {
        project("requested", null, 1, 1000);
        var admitted = admit("idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        markFailed(operationId, "invalid_action_response", 1, 0);

        var replayed = admit("idem", "digest", response("allow"), 20);

        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.operation().state()).isEqualTo("FAILED");
        assertThat(replayed.operation().failureCode()).isEqualTo("invalid_action_response");
        assertThat(stringColumn("receipt_id", operationId)).isEqualTo("rcpt-1");
        assertThat(actions.deliverable(Long.MAX_VALUE)).isEmpty();
    }

    // Both mutating replay arms re-check the mutable actor gate: a caller
    // admitted only by the Workspace role loses the resurrect the moment
    // the role is revoked, instead of re-arming a delivery it may no longer
    // make — while the read-only replay of the recorded failure stays open
    // to it (review round 10, R10-1).
    @Test
    void aReplayedFailedResponseIsNotReadmittedOnceTheOperatorRoleWasRevoked() {
        bindWorkspace();
        grantRole("operator", "OPERATOR");
        project("requested", null, 1, 1000);
        var admitted = admitAs("operator", "idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        markFailed(operationId, "action_response_delivery_failed", 10, 0);

        // The role arm admits the resurrect while the role stands.
        var readmitted = admitAs("operator", "idem", "digest", response("allow"), 20);
        assertThat(readmitted.replayed()).isTrue();
        assertThat(readmitted.operation().state()).isEqualTo("PENDING");

        markFailed(operationId, "action_response_delivery_failed", 10, 0);
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?"
                + " AND workspace_id = ?", TENANT, "workspace");

        assertThatThrownBy(() -> admitAs("operator", "idem", "digest", response("allow"), 30))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    var refusal = (ManagedAgentException) error;
                    assertThat(refusal.getStatus()).isEqualTo(403);
                    assertThat(refusal.getCode()).isEqualTo("action_forbidden");
                });
        assertThat(stringColumn("state", operationId)).isEqualTo("FAILED");
        assertThat(stringColumn("receipt_id", operationId)).isEqualTo("rcpt-1");
    }

    // The resurrect arm re-arms a delivery, so it must certify delivery
    // exactly like a fresh admission: a bound Session whose creator-keyed
    // execution facts lapsed (the creator lost its Workspace grant) gets
    // the fresh path's 409 instead of a PENDING row the arbiter can never
    // reach, and the recorded failure keeps its re-admissibility for when
    // the facts are restored (review round 12, R12-2).
    @Test
    void aReplayedFailedResponseIsNotReadmittedOnceTheExecutionFactsLapsed() {
        bindWorkspace();
        project("requested", null, 1, 1000);
        var admitted = admitAs("owner", "idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        markFailed(operationId, "action_response_delivery_failed", 10, 0);

        // The owner arm admits the resurrect while the facts stand.
        var readmitted = admitAs("owner", "idem", "digest", response("allow"), 20);
        assertThat(readmitted.replayed()).isTrue();
        assertThat(readmitted.operation().state()).isEqualTo("PENDING");

        markFailed(operationId, "action_response_delivery_failed", 10, 0);
        when(agents.hasExecutionRegistryFacts(anyString(), anyString())).thenReturn(false);

        assertThatThrownBy(() -> admitAs("owner", "idem", "digest", response("allow"), 30))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    var refusal = (ManagedAgentException) error;
                    assertThat(refusal.getStatus()).isEqualTo(409);
                    assertThat(refusal.getCode()).isEqualTo("workspace_unavailable");
                });
        assertThat(stringColumn("state", operationId)).isEqualTo("FAILED");
        assertThat(stringColumn("receipt_id", operationId)).isEqualTo("rcpt-1");
    }

    // The digest-match heal settles the row too, so it answers the revoked
    // role the same way.
    @Test
    void aReplayedDecisionExpiredResponseIsNotSettledOnceTheOperatorRoleWasRevoked() {
        bindWorkspace();
        grantRole("operator", "OPERATOR");
        project("requested", null, 1, 1000);
        var admitted = admitAs("operator", "idem", "digest", response("allow"), 10);
        String operationId = admitted.operation().operationId();
        markFailed(operationId, "action_response_decision_expired", 10, 0);
        project("decided", response("allow"), 2, 1000);

        // The role arm admits the heal while the role stands.
        var settled = admitAs("operator", "idem", "digest", response("allow"), 2000);
        assertThat(settled.operation().state()).isEqualTo("COMPLETED");

        markFailed(operationId, "action_response_decision_expired", 10, 0);
        jdbc.update("UPDATE ma_operation SET decision_receipt_id = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND operation_id = ?",
                TENANT, SESSION, operationId);
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?"
                + " AND workspace_id = ?", TENANT, "workspace");

        assertThatThrownBy(() -> admitAs("operator", "idem", "digest", response("allow"), 3000))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    var refusal = (ManagedAgentException) error;
                    assertThat(refusal.getStatus()).isEqualTo(403);
                    assertThat(refusal.getCode()).isEqualTo("action_forbidden");
                });
        assertThat(stringColumn("state", operationId)).isEqualTo("FAILED");
        assertThat(stringColumn("decision_receipt_id", operationId)).isNull();
    }

    // The external Shell profile runs commands in the owner's runtime
    // exactly like the public Shell family, so a Workspace operator who is
    // not the recorded owner must not answer its Actions either (review
    // round 6, R6-1).
    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-shell/1", "hosted-workspace-external-shell/1"})
    void onlyTheRecordedOwnerMayAnswerAShellProfilesActions(String profile) {
        bindWorkspace();
        grantRole("operator", "OPERATOR");
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?",
                profile, TENANT, SESSION);
        project("requested", null, 1, 1000);

        assertThatThrownBy(() -> admitAs("operator", "idem", "digest", response("allow"), 10))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    var refusal = (ManagedAgentException) error;
                    assertThat(refusal.getStatus()).isEqualTo(403);
                    assertThat(refusal.getCode()).isEqualTo("action_forbidden");
                    assertThat(refusal.getMessage()).contains("recorded owner");
                });

        assertThat(admitAs("owner", "idem", "digest", response("allow"), 10).operation().state())
                .isEqualTo("PENDING");
    }

    private OperationAdmission admit(String key, String digest, JsonNode body, long now) {
        return admitAs(null, key, digest, body, now);
    }

    @ParameterizedTest
    @CsvSource({"RUNNING,allow,false,3", "ACCEPTED,allow,false,3", "RUNNING,deny,true,2",
            "CANCELLED,allow,true,2", "COMPLETED,allow,true,2", "CANCELLING,allow,true,2",
            "FAILED,allow,true,2", "RECOVERY_BLOCKED,allow,true,2"})
    void planExitUsesItsActiveTurnAfterLivePolicyChanges(String turnStatus, String option,
            boolean expectedPlan, long expectedRevision) {
        jdbc.update("UPDATE ma_session SET approval_mode='default', selected_approval_mode='yolo',"
                + " approval_revision=2, is_plan_enabled=TRUE WHERE tenant_id=? AND session_id=?", TENANT, SESSION);
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                        + "status,approval_mode,approval_revision,is_plan_enabled,gmt_create,gmt_modified)"
                        + " VALUES (?,?,'turn','turn','[]','digest',?,'default',1,TRUE,0,0)",
                TENANT, SESSION, turnStatus);
        ObjectNode options = planExitOptions();
        trace.clear();
        project("requested", null, 1, options);
        project("decided", response(option), 2, options);
        if (option.equals("allow")) {
            trace.assertSessionBeforeTurn(TENANT, SESSION);
        } else {
            assertThat(trace.successful(TENANT, SESSION)).noneMatch(StoreLockTrace.Event::turn);
        }
        assertThat(jdbc.queryForObject("SELECT is_plan_enabled FROM ma_session WHERE tenant_id=? AND session_id=?",
                Boolean.class, TENANT, SESSION)).isEqualTo(expectedPlan);
        assertThat(jdbc.queryForObject("SELECT approval_revision FROM ma_session WHERE tenant_id=? AND session_id=?",
                Long.class, TENANT, SESSION)).isEqualTo(expectedRevision);
        assertThat(jdbc.queryForObject("SELECT selected_approval_mode FROM ma_session WHERE tenant_id=? AND session_id=?",
                String.class, TENANT, SESSION)).isEqualTo("yolo");
        assertThat(jdbc.queryForObject("SELECT approval_revision FROM ma_turn WHERE tenant_id=? AND session_id=?",
                Long.class, TENANT, SESSION)).isEqualTo(1);
    }

    @Test
    void uncapturedPlanExitApprovalDecidesWithoutReleasingPlan() {
        jdbc.update("UPDATE ma_session SET approval_mode='default', selected_approval_mode='yolo',"
                + " approval_revision=2, is_plan_enabled=TRUE WHERE tenant_id=? AND session_id=?", TENANT, SESSION);
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                        + "status,approval_mode,approval_revision,is_plan_enabled,gmt_create,gmt_modified)"
                        + " VALUES (?,?,'turn','turn','[]','digest','RUNNING','default',1,TRUE,0,0)",
                TENANT, SESSION);
        ObjectNode options = planExitOptions();
        options.remove("continuationRef");
        project("requested", null, 1, options);
        project("decided", response("allow"), 2, options);
        assertThat(actions.find(TENANT, SESSION, ACTION).orElseThrow().state()).isEqualTo("decided");
        assertThat(jdbc.queryForObject("SELECT is_plan_enabled FROM ma_session WHERE tenant_id=? AND session_id=?",
                Boolean.class, TENANT, SESSION)).isTrue();
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "turn",
            "mcp-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "extensions-components-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "hooks-activation-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
    })
    void planExitApprovesAndRestoresExecutionModeAcrossRuntimeOwners(String runtimeOwnerId) {
        jdbc.update("UPDATE ma_session SET approval_mode='default', selected_approval_mode='auto-edit',"
                + " approval_revision=2, is_plan_enabled=TRUE WHERE tenant_id=? AND session_id=?", TENANT, SESSION);
        jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                        + "status,approval_mode,approval_revision,is_plan_enabled,gmt_create,gmt_modified)"
                        + " VALUES (?,?,'turn','turn','[]','digest','RUNNING','auto-edit',2,TRUE,0,0)",
                TENANT, SESSION);
        ObjectNode options = planExitOptions(runtimeOwnerId, runtimeOwnerId.startsWith("hooks-activation-"));
        project("requested", null, 1, options);
        project("decided", response("allow"), 2, options);
        assertThat(jdbc.queryForObject("SELECT is_plan_enabled FROM ma_session WHERE tenant_id=? AND session_id=?",
                Boolean.class, TENANT, SESSION)).isFalse();
        assertThat(jdbc.queryForObject("SELECT selected_approval_mode FROM ma_session WHERE tenant_id=? AND session_id=?",
                String.class, TENANT, SESSION)).isEqualTo("auto-edit");
        assertThat(jdbc.queryForObject("SELECT approval_revision FROM ma_session WHERE tenant_id=? AND session_id=?",
                Long.class, TENANT, SESSION)).isEqualTo(3L);
    }

    @Test
    void activationHookOwnerRemainsRejectedForNonPlanExitAndMismatchedContinuations() {
        String runtimeOwnerId = "hooks-activation-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
        ObjectNode input = JSON.createObjectNode().put("harnessSessionId", SESSION)
                .put("runtimeSessionId", runtimeOwnerId)
                .put("payloadJson", "{\"toolName\":\"write_file\",\"input\":{\"file_path\":\"a.txt\",\"content\":\"x\"}}");
        ObjectNode inputRef = storeBody("write-input", "managed-tool-input", input);
        ObjectNode definitionRef = storeBody("definition", "managed-definition", JSON.createObjectNode());
        ObjectNode continuation = JSON.createObjectNode().put("v", 1).put("promptId", "turn")
                .put("batchId", "batch").put("model", "model").put("round", 0)
                .put("stage", "approval").put("approvalOrdinal", 0).put("actionId", ACTION);
        continuation.putObject("sessionKey").put("tenantId", TENANT).put("workspaceId", "workspace").put("sessionId", SESSION);
        continuation.putObject("sourceActivation").put("activationId", "activation").put("epoch", 1);
        continuation.putObject("runtime").put("runtimeSessionId", runtimeOwnerId).put("bindingId", "binding")
                .put("generation", "1").put("workspaceGeneration", "1");
        continuation.set("definitionRef", definitionRef);
        continuation.set("rootSnapshotRef", storeBody("snapshot", "managed-checkpoint", JSON.createObjectNode()));
        continuation.set("assistantRef", storeBody("assistant", "managed-message", JSON.createObjectNode()));
        ObjectNode call = continuation.putArray("calls").addObject().put("runtimeCallId", "runtime-call")
                .put("requestDigest", "digest").put("argsDigest", "digest")
                .put("prepareKey", runtimeOwnerId + ":runtime-call")
                .put("partIndex", 0).put("actionId", ACTION);
        call.putObject("prepareReference").put("sessionId", runtimeOwnerId).put("promptId", "turn")
                .put("callId", "runtime-call").put("argsDigest", "digest");
        call.putNull("refusal");
        call.putObject("call").put("name", "write_file").put("callId", "call");
        call.set("inputRef", inputRef);
        call.set("definitionRef", definitionRef);
        ObjectNode options = JSON.createObjectNode().put("v", 3).put("requestId", ACTION).put("turnId", "turn")
                .put("functionCallId", "call").put("toolName", "write_file").put("policyRevision", "hosted-tool-approval/1")
                .put("inputRevision", 1).put("createdAt", 1).put("expiresAt", 1000);
        options.putArray("options").addObject().put("id", "allow").put("label", "Allow");
        options.withArray("options").addObject().put("id", "deny").put("label", "Deny");
        options.set("inputRef", inputRef);
        options.set("continuationRef", storeBody("write-continuation", "hosted-approval-continuation", continuation));
        assertThatThrownBy(() -> project("requested", null, 1, options))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("Native Runtime owner conflicts.");

        // Multi-call batch starting with exit_plan_mode on hooks-activation-* is also rejected.
        ObjectNode planInput = JSON.createObjectNode().put("harnessSessionId", SESSION)
                .put("runtimeSessionId", runtimeOwnerId)
                .put("payloadJson", "{\"toolName\":\"exit_plan_mode\",\"input\":{\"plan\":\"Read then edit\"}}");
        ObjectNode planInputRef = storeBody("plan-neg-input", "managed-tool-input", planInput);
        ObjectNode multiContinuation = continuation.deepCopy();
        ObjectNode firstMultiCall = (ObjectNode) multiContinuation.withArray("calls").get(0);
        ((ObjectNode) firstMultiCall.get("call")).put("name", "exit_plan_mode");
        firstMultiCall.set("inputRef", planInputRef);
        ObjectNode secondCall = multiContinuation.withArray("calls").addObject().put("runtimeCallId", "runtime-call-2")
                .put("requestDigest", "digest").put("argsDigest", "digest")
                .put("prepareKey", runtimeOwnerId + ":runtime-call-2")
                .put("partIndex", 1).putNull("actionId");
        secondCall.putObject("prepareReference").put("sessionId", runtimeOwnerId).put("promptId", "turn")
                .put("callId", "runtime-call-2").put("argsDigest", "digest");
        secondCall.putNull("refusal");
        secondCall.putObject("call").put("name", "write_file").put("callId", "call-2");
        secondCall.set("inputRef", inputRef);
        secondCall.set("definitionRef", definitionRef);
        ObjectNode multiOptions = options.deepCopy().put("toolName", "exit_plan_mode");
        multiOptions.set("inputRef", planInputRef);
        multiOptions.set("continuationRef",
                storeBody("multi-plan-continuation", "hosted-approval-continuation", multiContinuation));
        jdbc.update("DELETE FROM ma_resource WHERE tenant_id=? AND session_id=? AND resource_id='options'", TENANT, SESSION);
        assertThatThrownBy(() -> project("requested", null, 1, multiOptions))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("Native Runtime owner conflicts.");

        // Single exit_plan_mode on hooks-activation-* still enforces prepareReference/prepareKey correlation.
        ObjectNode mismatchedKey = continuation.deepCopy();
        ObjectNode mismatchedKeyCall = (ObjectNode) mismatchedKey.withArray("calls").get(0);
        ((ObjectNode) mismatchedKeyCall.get("call")).put("name", "exit_plan_mode");
        mismatchedKeyCall.set("inputRef", planInputRef);
        mismatchedKeyCall.put("prepareKey", "foreign-owner:runtime-call");
        ObjectNode mismatchedKeyOptions = options.deepCopy().put("toolName", "exit_plan_mode");
        mismatchedKeyOptions.set("inputRef", planInputRef);
        mismatchedKeyOptions.set("continuationRef",
                storeBody("mismatch-key-continuation", "hosted-approval-continuation", mismatchedKey));
        jdbc.update("DELETE FROM ma_resource WHERE tenant_id=? AND session_id=? AND resource_id='options'", TENANT, SESSION);
        assertThatThrownBy(() -> project("requested", null, 1, mismatchedKeyOptions))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("Native Runtime correlation conflicts.");

        ObjectNode mismatchedSession = continuation.deepCopy();
        ObjectNode mismatchedSessionCall = (ObjectNode) mismatchedSession.withArray("calls").get(0);
        ((ObjectNode) mismatchedSessionCall.get("call")).put("name", "exit_plan_mode");
        mismatchedSessionCall.set("inputRef", planInputRef);
        ((ObjectNode) mismatchedSessionCall.get("prepareReference")).put("sessionId", "foreign-owner");
        ObjectNode mismatchedSessionOptions = options.deepCopy().put("toolName", "exit_plan_mode");
        mismatchedSessionOptions.set("inputRef", planInputRef);
        mismatchedSessionOptions.set("continuationRef",
                storeBody("mismatch-session-continuation", "hosted-approval-continuation", mismatchedSession));
        jdbc.update("DELETE FROM ma_resource WHERE tenant_id=? AND session_id=? AND resource_id='options'", TENANT, SESSION);
        assertThatThrownBy(() -> project("requested", null, 1, mismatchedSessionOptions))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("Native Runtime correlation conflicts.");
    }

    private ObjectNode planExitOptions() {
        return planExitOptions("turn", false);
    }

    private ObjectNode planExitOptions(String runtimeOwnerId, boolean withHookResults) {
        ObjectNode input = JSON.createObjectNode().put("harnessSessionId", SESSION)
                .put("runtimeSessionId", runtimeOwnerId)
                .put("payloadJson", "{\"toolName\":\"exit_plan_mode\",\"input\":{\"plan\":\"Read then edit\"}}");
        ObjectNode inputRef = storeBody("plan-input", "managed-tool-input", input);
        ObjectNode definitionRef = storeBody("definition", "managed-definition", JSON.createObjectNode());
        ObjectNode continuation = JSON.createObjectNode().put("v", 1).put("promptId", "turn")
                .put("batchId", "batch").put("model", "model").put("round", 0)
                .put("stage", "approval").put("approvalOrdinal", 0).put("actionId", ACTION);
        continuation.putObject("sessionKey").put("tenantId", TENANT).put("workspaceId", "workspace").put("sessionId", SESSION);
        continuation.putObject("sourceActivation").put("activationId", "activation").put("epoch", 1);
        continuation.putObject("runtime").put("runtimeSessionId", runtimeOwnerId).put("bindingId", "binding")
                .put("generation", "1").put("workspaceGeneration", "1");
        continuation.set("definitionRef", definitionRef);
        continuation.set("rootSnapshotRef", storeBody("snapshot", "managed-checkpoint", JSON.createObjectNode()));
        continuation.set("assistantRef", storeBody("assistant", "managed-message", JSON.createObjectNode()));
        ObjectNode call = continuation.putArray("calls").addObject().put("runtimeCallId", "runtime-call")
                .put("requestDigest", "digest").put("argsDigest", "digest")
                .put("prepareKey", runtimeOwnerId + ":runtime-call")
                .put("partIndex", 0).put("actionId", ACTION);
        call.putObject("prepareReference").put("sessionId", runtimeOwnerId).put("promptId", "turn")
                .put("callId", "runtime-call").put("argsDigest", "digest");
        call.putNull("refusal");
        call.putObject("call").put("name", "exit_plan_mode").put("callId", "call");
        call.set("inputRef", inputRef);
        call.set("definitionRef", definitionRef);
        if (withHookResults) {
            var hookResults = call.putArray("hookResults");
            hookResults.addObject().put("event", "PreToolUse").put("resultDigest", "d".repeat(64));
            hookResults.addObject().put("event", "PermissionRequest").put("resultDigest", "e".repeat(64));
        }
        ObjectNode options = JSON.createObjectNode().put("v", 3).put("requestId", ACTION).put("turnId", "turn")
                .put("functionCallId", "call").put("toolName", "exit_plan_mode").put("policyRevision", "hosted-tool-approval/1")
                .put("inputRevision", 1).put("createdAt", 1).put("expiresAt", 1000);
        options.putArray("options").addObject().put("id", "allow").put("label", "Allow");
        options.withArray("options").addObject().put("id", "deny").put("label", "Deny");
        options.set("inputRef", inputRef);
        options.set("continuationRef", storeBody("continuation", "hosted-approval-continuation", continuation));
        return options;
    }

    @ParameterizedTest
    @CsvSource({"3,true", "3,false"})
    void actionOptionsPreserveOnlyAnExplicitHumanDecisionRequirement(int version, boolean required) {
        ObjectNode options = planExitOptions().put("v", version).put("requiresHumanDecision", required);
        if (version < 3) {
            options.remove("continuationRef");
        }
        if (version < 2) {
            options.remove("inputRef");
        }
        if (required) {
            project("requested", null, 1, options);
            assertThat(actions.find(TENANT, SESSION, ACTION).orElseThrow().options().path("requiresHumanDecision").booleanValue()).isTrue();
        } else {
            assertThatThrownBy(() -> project("requested", null, 1, options)).isInstanceOf(ManagedAgentException.class);
        }
    }

    @Test
    void projectsAndFindsCommandStepApproval() throws Exception {
        String id = "command_approval_" + "b".repeat(48);
        ObjectNode options = planExitOptions();
        options.put("requestId", id).put("toolName", "run_shell_command");
        ObjectNode inputRef = storeBody("command-input", "managed-extension-command-input",
                JSON.createObjectNode().put("command", "printf rewritten").put("timeout", 120000));
        options.set("inputRef", inputRef);
        ObjectNode continuation = (ObjectNode) JSON.readTree(jdbc.queryForObject(
                "SELECT inline_bytes FROM ma_resource WHERE tenant_id=? AND session_id=? AND resource_id=?",
                byte[].class, TENANT, SESSION, "continuation"));
        continuation.put("actionId", id);
        ObjectNode call = (ObjectNode) continuation.withArray("calls").get(0);
        call.put("actionId", id);
        ((ObjectNode) call.path("call")).put("name", "skill");
        ObjectNode step = continuation.putObject("commandStep").put("toolStageId", "command-stage")
                .put("toolName", "shell").put("configRevision", 1);
        step.set("inputRef", inputRef);
        options.set("continuationRef", storeBody("command-continuation", "hosted-approval-continuation", continuation));

        project("requested", null, 1, options);

        assertThat(actions.find(TENANT, SESSION, id).orElseThrow().options()).isEqualTo(options);
    }

    @Test
    void packageChildRequiresItsOwnersActiveLaunchEvenOnDecisionReplay() {
        String child = "child";
        var lineage = new com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage(SESSION, SESSION, "run", 1);
        when(agents.findChildLineage(TENANT, child)).thenReturn(lineage);
        jdbc.update("UPDATE ma_session SET owner_actor_key='owner' WHERE tenant_id=? AND session_id=?", TENANT, SESSION);
        jdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,status,owner_actor_key,gmt_create,gmt_modified)"
                + " VALUES (?,?,'agent','ACTIVE','owner',0,0)", TENANT, child);
        for (String session : java.util.List.of(SESSION, child)) {
            ManagedReceipts.insertCreation(jdbc, TENANT, ManagedWorkspaceRegistry.actorKey(TENANT, "owner"), "create-" + session,
                    "digest", session, null, 0);
            jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,status,gmt_create,gmt_modified)"
                    + " VALUES (?,?,?,?, '[]','digest','RUNNING',0,0)", TENANT, session, session + "-turn", session.equals(child) ? "turn" : "parent-prompt");
        }
        ManagedReceipts.pinExternalPackageChildAdmission(jdbc, TENANT, SESSION);
        ObjectNode envelope = JSON.createObjectNode();
        envelope.putObject("publicLaunch").put("version", 2).put("sourcePromptId", "parent-prompt").putObject("extensionAgent");
        ObjectNode run = JSON.createObjectNode().put("kind", "child_agent").put("childSessionId", child).put("stopRequested", false);
        run.putObject("run").put("execution", "running_attached");
        run.set("inputRef", storeBody("child-input", "managed-child-input", envelope));
        storeBody("child-run", "managed-child-run", run);
        jdbc.update("INSERT INTO ma_session_record (record_kind,tenant_id,workspace_id,session_id,domain,record_id,revision,record_resource_id,"
                + "gmt_create,first_sequence) VALUES ('DOMAIN',?,'workspace',?,'child_run','run',1,'child-run',0,1)", TENANT, SESSION);
        assertThat(actions.packageChildGrant(TENANT, "owner", SESSION, child)).isEmpty();
        ManagedReceipts.pinExternalPackageChildAdmission(jdbc, TENANT, child);
        assertThat(actions.packageChildGrant(TENANT, "owner", SESSION, child)).hasValueSatisfying(grant -> {
            assertThat(grant.parentTurnId()).isEqualTo("session-turn");
            assertThat(grant.parentChildRunId()).isEqualTo("run");
        });
        assertThat(actions.packageChildGrant(TENANT, "owner", "another-root", child)).isEmpty();
        assertThat(actions.packageChildGrant(TENANT, "other", SESSION, child)).isEmpty();
        project("requested", null, 1, 1000);
        jdbc.update("UPDATE ma_session_record SET session_id=? WHERE record_kind='ACTION' AND tenant_id=? AND session_id=?", child, TENANT, SESSION);
        java.util.function.Supplier<OperationAdmission> decide = () -> transactions.execute(status -> actions.admit(TENANT, child,
                "owner", "actor", "key", "digest", ACTION, response("allow"), 10));
        var first = decide.get();
        assertThat(first.replayed()).isFalse();
        assertThat(decide.get().replayed()).isTrue();
        String operationId = first.operation().operationId();
        markFailed(child, operationId, "action_response_delivery_failed", 10, 0);
        var retried = decide.get();
        assertThat(retried.replayed()).isTrue();
        assertThat(retried.operation().operationId()).isEqualTo(operationId);
        assertThat(retried.operation().state()).isEqualTo("PENDING");
        markFailed(child, operationId, "action_response_delivery_failed", 10, 0);
        var failed = agents.findOperation(TENANT, child, operationId).orElseThrow();
        assertThat(failed.state()).isEqualTo("FAILED");

        jdbc.update("UPDATE ma_turn SET status='CANCELLED' WHERE tenant_id=? AND session_id=?", TENANT, SESSION);
        assertThatThrownBy(decide::get).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("child_action_unavailable"));
        assertThat(agents.findOperation(TENANT, child, operationId)).contains(failed);

        jdbc.update("UPDATE ma_turn SET status='RUNNING' WHERE tenant_id=? AND session_id=?", TENANT, SESSION);
        storeBody("stopped-run", "managed-child-run", run.put("stopRequested", true));
        jdbc.update("UPDATE ma_session_record SET record_resource_id='stopped-run' WHERE tenant_id=? AND session_id=? AND domain='child_run'", TENANT, SESSION);
        assertThat(actions.packageChildGrant(TENANT, "owner", SESSION, child)).isEmpty();
        assertThatThrownBy(decide::get).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo("child_action_unavailable"));
        assertThat(agents.findOperation(TENANT, child, operationId)).contains(failed);
    }

    private OperationAdmission admitAs(String actor, String key, String digest, JsonNode body, long now) {
        return transactions.execute(status -> actions.admit(TENANT, SESSION, actor,
                actor == null ? "anonymous" : actor + "-digest", key, digest, ACTION, body, now));
    }

    // The terminally failed first delivery: budget spent, receipt written,
    // out of every recovery scan.
    private void markFailed(String operationId, String failureCode, int attempts, int exempt) {
        markFailed(SESSION, operationId, failureCode, attempts, exempt);
    }

    private void markFailed(String sessionId, String operationId, String failureCode, int attempts, int exempt) {
        jdbc.update("UPDATE ma_operation SET state = 'FAILED', phase = 'FAILED',"
                        + " delivery_state = 'CONFIRMED', admission_stage = 'JAVA_DURABLE',"
                        + " session_status_before = 'ACTIVE', receipt_id = 'rcpt-1',"
                        + " attempt_count = ?, budget_exempt_attempt = ?, available_at = 0,"
                        + " completed_at = 0, failure_code = ? WHERE tenant_id = ?"
                        + " AND session_id = ? AND operation_id = ?",
                attempts, exempt, failureCode, TENANT, sessionId, operationId);
    }

    private void lease(String operationId) {
        jdbc.update("UPDATE ma_operation SET claim_owner = 'owner', claim_generation = 2,"
                        + " claim_until = (" + ManagedSchemaTime.SQL_NOW + " + 100000),"
                        + " state = 'RUNNING', delivery_state = 'LEASED' WHERE tenant_id = ?"
                        + " AND session_id = ? AND operation_id = ?",
                TENANT, SESSION, operationId);
    }

    private OperationRecord operation(String operationId) {
        return agents.findOperation(TENANT, SESSION, operationId).orElseThrow();
    }

    // A bound Session: the Workspace row, the binding columns the contract
    // requires, and the recorded owner the identity arm matches.
    private void bindWorkspace() {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                        + " workspace_generation, storage_id, display_name, config_ref,"
                        + " policy_ref, state) VALUES (?, 'workspace', 1, 'storage',"
                        + " 'Workspace', 'config', 'policy', 'ACTIVE')", TENANT);
        jdbc.update("UPDATE ma_session SET workspace_id = 'workspace',"
                        + " workspace_generation = 1, workspace_storage_id = 'storage',"
                        + " cwd_relative = '.', context_config_ref = 'config',"
                        + " context_revision = 1, workspace_config_ref = 'config',"
                        + " workspace_policy_ref = 'policy', owner_actor_key = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                "owner", TENANT, SESSION);
    }

    private void grantRole(String actor, String role) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id,"
                        + " actor_id, role) VALUES (?, 'workspace', ?, ?)",
                TENANT, ManagedWorkspaceRegistry.actorKey(TENANT, actor), role);
    }

    private String stringColumn(String name, String operationId) {
        return jdbc.queryForObject("SELECT " + name + " FROM ma_operation"
                        + " WHERE tenant_id = ? AND session_id = ? AND operation_id = ?",
                String.class, TENANT, SESSION, operationId);
    }

    private Integer intColumn(String name, String operationId) {
        return jdbc.queryForObject("SELECT " + name + " FROM ma_operation"
                        + " WHERE tenant_id = ? AND session_id = ? AND operation_id = ?",
                Integer.class, TENANT, SESSION, operationId);
    }

    private void project(String state, JsonNode answer, long sequence, long expiresAt) {
        ObjectNode options = JSON.createObjectNode().put("v", 3).put("requestId", ACTION).put("turnId", "turn")
                .put("functionCallId", "call").put("toolName", "write_file").put("policyRevision", "hosted-tool-approval/1")
                .put("inputRevision", 1).put("createdAt", 1).put("expiresAt", expiresAt);
        options.putArray("options").addObject().put("id", "allow").put("label", "Allow");
        options.withArray("options").addObject().put("id", "deny").put("label", "Deny");
        project(state, answer, sequence, options);
    }

    private void project(String state, JsonNode answer, long sequence, ObjectNode options) {
        ObjectNode optionsRef = storeBody("options", "managed-action-options", options);
        ObjectNode decision = null;
        if (answer != null) {
            ObjectNode body = JSON.createObjectNode().put("v", 1).put("optionId", answer.path("optionId").asText())
                    .put("inputRevision", 1).put("policyRevision", "hosted-tool-approval/1");
            decision = storeBody("decision", "managed-action-decision", body);
        }
        ObjectNode envelope = JSON.createObjectNode().put("v", 1).put("sequence", sequence).put("eventId", "action:" + sequence)
                .put("kind", "action.changed").put("occurredAt", sequence);
        envelope.putObject("sessionKey").put("tenantId", TENANT).put("workspaceId", "workspace").put("sessionId", SESSION);
        ObjectNode payload = envelope.putObject("payload").put("requestId", options.path("requestId").asText())
                .put("kind", "permission").put("source", "tool_call")
                .put("inputRevision", 1).put("state", state);
        payload.set("optionsRef", optionsRef);
        if (decision == null) {
            payload.putNull("decisionRef");
        } else {
            payload.set("decisionRef", decision);
        }
        ObjectNode record = JSON.createObjectNode().put("subtype", "managed_session_event_v1");
        record.set("managedSession", envelope);
        transactions.executeWithoutResult(status -> actions.apply(TENANT, "workspace", SESSION, sequence, 1,
                record.toString().getBytes(StandardCharsets.UTF_8), id -> jdbc.queryForObject("SELECT * FROM ma_resource WHERE tenant_id=? AND session_id=? AND resource_id=?",
                        (row, n) -> new StoredResource(id, row.getString("kind"), row.getInt("schema_version"), row.getLong("byte_length"),
                                row.getString("sha256"), row.getBytes("inline_bytes")), TENANT, SESSION, id)));
    }

    private ObjectNode storeBody(String id, String kind, JsonNode body) {
        try {
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
            jdbc.update("INSERT INTO ma_resource (tenant_id,workspace_id,session_id,resource_id,kind,"
                            + "schema_version,byte_length,sha256,storage_kind,inline_bytes,state,gmt_create)"
                            + " VALUES (?,?,?,?,?,1,?,?,'MYSQL_INLINE',?,'REFERENCED'," + ManagedSchemaTime.SQL_NOW + ") ON DUPLICATE KEY UPDATE resource_id=resource_id",
                    TENANT, "workspace", SESSION, id, kind, bytes.length, digest, bytes);
            return JSON.createObjectNode().put("resourceId", id).put("kind", kind).put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", digest);
        } catch (java.security.NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    private JsonNode response(String option) {
        return JSON.createObjectNode().put("optionId", option).put("inputRevision", 1).put("policyRevision", "hosted-tool-approval/1");
    }
}
