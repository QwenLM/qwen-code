package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** Design 2026-12-21-hosted-journal-commit-batching, §4.4. */
class JournalCommitBatchTest {
    private static final String TENANT = "batch-tenant";
    private final ObjectMapper json = new ObjectMapper();
    private JdbcTemplate jdbc;
    private JdbcManagedSessionStore sessions;
    private TransactionTemplate transactions;

    protected DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:batch-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setup() {
        DataSource source = dataSource();
        jdbc = new JdbcTemplate(source);
        sessions = VerificationFixtures.managedSessionStore(jdbc, new JdbcManagedExtensionRecordStore(jdbc));
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
    }

    @Test
    void batchStoresWhatSequentialCommitsStore() {
        ExtensionRecordJournal sequential = open("sequential");
        List<CommitReceipt> one = new ArrayList<>();
        for (String id : List.of("m1", "m2", "m3")) {
            CommitTransactionRequest request = message(sequential, id);
            one.add(transactions.execute(status -> sequential.commit(request)));
            sequential.committed(request);
        }
        ExtensionRecordJournal batched = open("batched");
        List<CommitTransactionRequest> batch = held(batched, "m1", "m2", "m3");

        List<CommitReceipt> receipts = commitBatch("batched", batch);

        assertThat(receipts).extracting(CommitReceipt::journalRevision).containsExactly(2L, 3L, 4L);
        assertThat(receipts).extracting(CommitReceipt::commitDigest)
                .containsExactlyElementsOf(one.stream().map(CommitReceipt::commitDigest).toList());
        assertThat(receipts).noneMatch(CommitReceipt::replayed);
        assertThat(transactionRows("batched")).isEqualTo(transactionRows("sequential"));
        assertThat(head("batched")).isEqualTo(head("sequential"));
        assertThat(count("ma_resource", "batched")).isEqualTo(count("ma_resource", "sequential"));
    }

    @Test
    void aLandedBatchIsAnsweredAsAReplay() {
        ExtensionRecordJournal journal = open("replay");
        List<CommitTransactionRequest> batch = held(journal, "m1", "m2");
        List<CommitReceipt> first = commitBatch("replay", batch);

        List<CommitReceipt> again = commitBatch("replay", batch);

        assertThat(again).allMatch(CommitReceipt::replayed);
        assertThat(again).extracting(CommitReceipt::journalRevision)
                .containsExactlyElementsOf(first.stream().map(CommitReceipt::journalRevision).toList());
        assertThat(revision("replay")).isEqualTo(3L);
    }

    @Test
    void aPartlyStoredBatchIsRefused() {
        ExtensionRecordJournal journal = open("partial");
        CommitTransactionRequest stored = message(journal, "m1");
        transactions.executeWithoutResult(status -> journal.commit(stored));
        journal.committed(stored);
        CommitTransactionRequest fresh = message(journal, "m2");

        assertThatThrownBy(() -> commitBatch("partial", List.of(stored, fresh)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode())
                                .isEqualTo(ManagedSessionStoreModels.ERROR_IDEMPOTENCY_CONFLICT));
        assertThat(revision("partial")).isEqualTo(2L);
    }

    @Test
    void aRefusedCommitRollsBackTheWholeBatch() {
        ExtensionRecordJournal journal = open("rollback");
        CommitTransactionRequest first = message(journal, "m1");
        journal.committed(first);
        CommitTransactionRequest stale = message(journal, "m2");
        CommitTransactionRequest second = new CommitTransactionRequest(stale.workspaceId(), stale.writerId(),
                stale.writerGeneration(), stale.expectedJournalRevision() + 1, stale.expectedCommittedSequence(),
                stale.transactionId(), stale.operation(), stale.commandId(), stale.contentDigest(), stale.firstSequence(),
                stale.lastSequence(), stale.eventCount(), stale.eventsDigest(), stale.previousCommitDigest(),
                stale.commitDigest(), stale.activationEpoch(), stale.latestCheckpointResourceId(), stale.recordCount(),
                stale.recordBytesBase64(), stale.recordDigest(), stale.resources());

        assertThatThrownBy(() -> commitBatch("rollback", List.of(first, second)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_head_conflict"));
        assertThat(revision("rollback")).isEqualTo(1L);
        assertThat(count("ma_session_journal_tx", "rollback")).isEqualTo(1);
    }

    @Test
    void hookRegistrationAndExecutionBatchMatchesSequentialCommits() throws Exception {
        assertBatchMatchesSequentialCommits("hook", this::hookRegistrationAndExecution);
    }

    @Test
    void mcpConfigurationAndOperationBatchMatchesSequentialCommits() throws Exception {
        assertBatchMatchesSequentialCommits("mcp", this::mcpConfigurationAndOperation);
    }

    @Test
    void onlyMessageAttemptAndPlanCommitsJoinABatch() {
        ExtensionRecordJournal journal = open("refused");
        CommitTransactionRequest message = message(journal, "m1");
        journal.committed(message);
        CommitTransactionRequest monitor = journal.request("monitor-1",
                json.createObjectNode().put("monitorId", "monitor-1"), 1000);
        CommitTransactionRequest disguisedDomain = journal.request("commitHookRecord", "disguised-1",
                ExtensionRecordJournal.bytes(json.createObjectNode().put("monitorId", "monitor-1")), 1000,
                event -> {}, records -> records, 0, "monitor_run", List.of());
        CommitTransactionRequest activation = journal.request("commitMessage", "a1", "body".getBytes(), 1000,
                event -> event.put("kind", "activation.changed"), lines -> lines);
        CommitTransactionRequest inputAccepted = journal.request("commitMessage", "i1", "body".getBytes(), 1000,
                event -> event.put("kind", "input.accepted"), lines -> lines);
        CommitTransactionRequest wakeRequested = journal.request("commitMessage", "k1", "body".getBytes(), 1000,
                event -> event.put("kind", "wake.requested"), lines -> lines);

        for (CommitTransactionRequest refused : List.of(monitor, disguisedDomain, activation, inputAccepted,
                wakeRequested)) {
            assertThatThrownBy(() -> commitBatch("refused", List.of(message, refused)))
                    .hasMessageContaining("commit batch")
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo(ManagedSessionStoreModels.ERROR_INVALID_REQUEST));
        }
        assertThat(revision("refused")).isEqualTo(1L);
    }

    private ExtensionRecordJournal open(String session) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, session);
        return transactions.execute(status -> new ExtensionRecordJournal(sessions, TENANT, "w1", session).open());
    }

    /** Requests built the way the Harness holds them: each extends the one before. */
    private List<CommitTransactionRequest> held(ExtensionRecordJournal journal, String... ids) {
        List<CommitTransactionRequest> batch = new ArrayList<>();
        for (String id : ids) {
            CommitTransactionRequest request = message(journal, id);
            journal.committed(request);
            batch.add(request);
        }
        return batch;
    }

    private List<CommitReceipt> commitBatch(String session, List<CommitTransactionRequest> batch) {
        return transactions.execute(status -> sessions.commitBatch(TENANT, session, ExtensionRecordJournal.TOKEN, batch));
    }

    private void assertBatchMatchesSequentialCommits(String name, HeldCommits commits) throws Exception {
        ExtensionRecordJournal sequential = open(name + "-seq");
        List<CommitReceipt> one = new ArrayList<>();
        for (CommitTransactionRequest request : commits.build(sequential)) {
            one.add(transactions.execute(status -> sequential.commit(request)));
        }

        List<CommitReceipt> receipts = commitBatch(name + "-batch", commits.build(open(name + "-batch")));

        assertThat(receipts).usingRecursiveComparison().isEqualTo(one);
        assertThat(receipts).noneMatch(CommitReceipt::replayed);
        assertThat(transactionRows(name + "-batch")).isEqualTo(transactionRows(name + "-seq"));
        assertThat(head(name + "-batch")).isEqualTo(head(name + "-seq"));
        assertThat(recordRows(name + "-batch")).isNotEmpty().isEqualTo(recordRows(name + "-seq"));
    }

    /** Builds a chain of commits, advancing the journal past each. */
    private interface HeldCommits {
        List<CommitTransactionRequest> build(ExtensionRecordJournal journal) throws Exception;
    }

    private List<CommitTransactionRequest> mcpConfigurationAndOperation(ExtensionRecordJournal journal) throws Exception {
        JsonNode fixtures = ManagedMcpRecordContractTest.fixtures();
        CommitResource data = new CommitResource("mcp-data", "mcp-data", 1, 2, ExtensionRecordJournal.sha256("{}"), "e30=");
        List<CommitTransactionRequest> requests = new ArrayList<>();
        for (String[] step : List.of(
                new String[] {"mcp_configuration", "configuration-intent"},
                new String[] {"mcp_configuration", "mcp_configuration-dispatch"},
                new String[] {"mcp_configuration", "configuration-settled"},
                new String[] {"mcp_operation", "operation-intent"},
                new String[] {"mcp_operation", "mcp_operation-dispatch"},
                new String[] {"mcp_operation", "operation-settled"})) {
            JsonNode body = ManagedMcpRecordContractTest.merge(fixtures.get("templates").get(step[0]),
                    mcpPatch(fixtures, step[1]));
            for (String field : List.of("catalogRef", "argsRef", "resultRef")) {
                if (body.path(field).isObject()) {
                    ((ObjectNode) body).set(field, resourceRef(data));
                }
            }
            CommitTransactionRequest request = journal.requestDomain(step[1], step[0], body, List.of(data), 1000);
            requests.add(request);
            journal.committed(request);
        }
        return requests;
    }

    private static JsonNode mcpPatch(JsonNode fixtures, String id) {
        for (JsonNode fixture : fixtures.get("cases")) {
            if (id.equals(fixture.get("id").textValue())) {
                return fixture.get("patch");
            }
        }
        for (JsonNode fixture : fixtures.get("successors")) {
            if (id.equals(fixture.get("id").textValue())) {
                return fixture.get("after");
            }
        }
        throw new AssertionError("Missing MCP fixture: " + id);
    }

    private List<CommitTransactionRequest> hookRegistrationAndExecution(
            ExtensionRecordJournal journal) {
        byte[] catalogBytes = ExtensionRecordJournal.bytes(json.createObjectNode().putArray("hooks"));
        CommitResource catalog = new CommitResource("managed-hook-catalog:" + ExtensionRecordJournal.sha256(catalogBytes),
                "managed-hook-catalog", 1, catalogBytes.length, ExtensionRecordJournal.sha256(catalogBytes),
                Base64.getEncoder().encodeToString(catalogBytes));
        byte[] inputBytes = ExtensionRecordJournal.bytes(json.createObjectNode().put("prompt", "hi"));
        CommitResource input = new CommitResource("managed-hook-input:" + ExtensionRecordJournal.sha256(inputBytes),
                "managed-hook-input", 1, inputBytes.length, ExtensionRecordJournal.sha256(inputBytes),
                Base64.getEncoder().encodeToString(inputBytes));
        ObjectNode planJson = json.createObjectNode().put("registrationId", "reg-1")
                .put("sequential", false);
        planJson.putArray("hooks");
        planJson.set("input", json.createObjectNode().put("prompt", "hi"));
        byte[] planBytes = ExtensionRecordJournal.bytes(planJson);
        CommitResource plan = new CommitResource("managed-hook-plan:" + ExtensionRecordJournal.sha256(planBytes),
                "managed-hook-plan", 1, planBytes.length, ExtensionRecordJournal.sha256(planBytes),
                Base64.getEncoder().encodeToString(planBytes));
        byte[] resultBytes = ExtensionRecordJournal.bytes(json.createObjectNode());
        CommitResource result = new CommitResource("managed-hook-result:" + ExtensionRecordJournal.sha256(resultBytes),
                "managed-hook-result", 1, resultBytes.length, ExtensionRecordJournal.sha256(resultBytes),
                Base64.getEncoder().encodeToString(resultBytes));
        String digest = ExtensionRecordJournal.sha256(catalogBytes);
        List<CommitTransactionRequest> requests = new ArrayList<>();
        for (String[] step : List.of(
                new String[] {"reg-1", "admitted"},
                new String[] {"reg-1:2", "running"},
                new String[] {"reg-1:3", "settled"})) {
            ObjectNode reg = hookRegistrationBody("reg-1", catalog, digest, step[1]);
            CommitTransactionRequest req = journal.request("commitHookRecord", step[0],
                    ExtensionRecordJournal.bytes(reg), 1000, event -> {}, lines -> lines, 0,
                    "hook_registration", "admitted".equals(step[1]) ? List.of(catalog) : List.of());
            requests.add(req);
            journal.committed(req);
        }
        for (String[] step : List.of(
                new String[] {"occ-1", "admitted", "intent", ""},
                new String[] {"occ-1:2", "running", "dispatch_started", ""},
                new String[] {"occ-1:3", "settled", "settled", "result"})) {
            CommitResource resRef = step[3].isEmpty() ? null : result;
            List<CommitResource> extras = "intent".equals(step[2])
                    ? List.of(plan, input)
                    : (resRef == null ? List.of() : List.of(resRef));
            ObjectNode exec = hookExecutionBody("occ-1", "reg-1", plan, input, resRef, digest, step[1], step[2]);
            CommitTransactionRequest req = journal.request("commitHookRecord", step[0],
                    ExtensionRecordJournal.bytes(exec), 1000, event -> {}, lines -> lines, 0,
                    "hook_execution", extras);
            requests.add(req);
            journal.committed(req);
        }
        return requests;
    }

    private ObjectNode resourceRef(CommitResource resource) {
        return json.createObjectNode()
                .put("resourceId", resource.resourceId())
                .put("kind", resource.kind())
                .put("schemaVersion", resource.schemaVersion())
                .put("byteLength", resource.byteLength())
                .put("digest", resource.digest());
    }

    private ObjectNode hookRun(String effectId, String digest, String state, String execution) {
        ObjectNode run = json.createObjectNode().put("state", state).putNull("reason")
                .putNull("executionCallId").put("effectId", effectId)
                .putNull("dispatchId").putNull("deliveryId").putNull("runtime").putNull("delivery");
        if (execution == null) {
            run.putNull("execution");
        } else {
            run.put("execution", execution);
        }
        run.putObject("definition").put("definitionId", "catalog-1")
                .put("definitionRevision", 1).put("definitionDigest", digest);
        return run;
    }

    private ObjectNode hookRegistrationBody(String id, CommitResource catalog, String digest, String state) {
        ObjectNode body = json.createObjectNode().put("registrationId", id)
                .put("catalogId", "catalog-1").put("catalogRevision", 1);
        body.set("catalogRef", resourceRef(catalog));
        body.set("run", hookRun(id, digest, state, null));
        return body;
    }

    private ObjectNode hookExecutionBody(String id, String regId, CommitResource plan, CommitResource input,
            CommitResource result, String digest, String state, String execution) {
        ObjectNode body = json.createObjectNode().put("hookExecutionId", id)
                .put("occurrenceId", id).put("runtimeSessionId", "rt-1")
                .put("registrationId", regId).put("eventName", "UserPromptSubmit")
                .put("ordinal", 0).put("hookId", "__plan__")
                .putNull("onceKey").put("cancelRequested", false);
        body.set("planRef", resourceRef(plan));
        body.set("inputRef", resourceRef(input));
        if (result == null) {
            body.putNull("resultRef");
        } else {
            body.set("resultRef", resourceRef(result));
        }
        body.set("run", hookRun(id, digest, state, execution));
        return body;
    }

    private CommitTransactionRequest message(ExtensionRecordJournal journal, String id) {
        ObjectNode message = json.createObjectNode().put("uuid", id).put("type", "user");
        message.putObject("message").putArray("parts").addObject().put("text", "text " + id);
        byte[] body = ExtensionRecordJournal.bytes(message);
        CommitResource content = new CommitResource("managed-message:" + ExtensionRecordJournal.sha256(body),
                "managed-message", 1, body.length, ExtensionRecordJournal.sha256(body),
                Base64.getEncoder().encodeToString(body));
        var base = journal.request("commitMessage", id, body, 1000, event -> {
            event.put("kind", "message.committed").put("eventId", "message:" + id);
            ObjectNode payload = event.putObject("payload").put("messageId", id).put("role", "user")
                    .putNull("parentMessageId");
            payload.putObject("contentRef").put("resourceId", content.resourceId()).put("kind", content.kind())
                    .put("schemaVersion", 1).put("byteLength", content.byteLength()).put("digest", content.digest());
        }, lines -> lines);
        return new CommitTransactionRequest(base.workspaceId(), base.writerId(), base.writerGeneration(),
                base.expectedJournalRevision(), base.expectedCommittedSequence(), base.transactionId(), base.operation(),
                base.commandId(), content.digest(), base.firstSequence(), base.lastSequence(), base.eventCount(),
                base.eventsDigest(), base.previousCommitDigest(), base.commitDigest(), base.activationEpoch(),
                base.latestCheckpointResourceId(), base.recordCount(), base.recordBytesBase64(), base.recordDigest(),
                List.of(content));
    }

    private List<Map<String, Object>> transactionRows(String session) {
        return jdbc.queryForList("SELECT journal_revision, operation, command_id, transaction_id, content_digest,"
                + " first_sequence, last_sequence, event_count, previous_commit_digest, commit_digest, writer_generation"
                + " FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ? ORDER BY journal_revision",
                TENANT, session);
    }

    private List<Map<String, Object>> recordRows(String session) {
        return jdbc.queryForList("SELECT domain, record_id, revision, first_sequence, settled_at FROM ma_session_record"
                + " WHERE tenant_id = ? AND session_id = ? ORDER BY domain, record_id", TENANT, session);
    }

    private Map<String, Object> head(String session) {
        return jdbc.queryForMap("SELECT journal_revision, committed_sequence, last_commit_digest, activation_epoch,"
                + " has_activity_diagnostics FROM ma_session_head WHERE tenant_id = ? AND harness_session_id = ?",
                TENANT, session);
    }

    private long revision(String session) {
        return ((Number) head(session).get("journal_revision")).longValue();
    }

    private int count(String table, String session) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM " + table + " WHERE tenant_id = ? AND session_id = ?",
                Integer.class, TENANT, session);
    }
}
