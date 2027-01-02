package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;

/** Replies of Turns the Harness starts itself reach the public event stream with the journal commit. */
class WakeReplyProjectionTest {
    private static final String TENANT = "wake-tenant";
    private static final String SESSION = "wake-session";
    private static final String TURN = "wake-recovery:" + "a".repeat(64);

    private final ObjectMapper json = new ObjectMapper();
    private JdbcTemplate jdbc;
    private ManagedAgentStore store;
    private JdbcManagedSessionStore sessions;
    private TransactionTemplate transactions;
    private ExtensionRecordJournal journal;

    protected DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:wake-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setup() {
        DataSource source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        store = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> { },
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new SdkHarnessRules());
        // Spring hands out this repository as a class proxy, whose own fields are all null.
        var records = new ProxyFactory(new JdbcManagedExtensionRecordStore(jdbc, store));
        records.setProxyTargetClass(true);
        sessions = VerificationFixtures.managedSessionStore(jdbc,
                (JdbcManagedExtensionRecordStore) records.getProxy());
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, SESSION);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, last_sequence,"
                + " covered_sequence, gmt_modified) VALUES (?, ?, 'SESSION', '', 0, 0, 0)", TENANT, SESSION);
        journal = transactions.execute(status ->
                new ExtensionRecordJournal(sessions, TENANT, "workspace", SESSION).open());
    }

    @Test
    void publishesEveryRoundOnceAndKeepsTheSourceInMessageHistory() {
        commit(message("m1", TURN, "loop", parts -> {
            parts.addObject().put("text", "private").put("thought", true);
            parts.addObject().put("text", "Checking.");
            call(parts);
        }));
        commit(message("m2", TURN, "loop", WakeReplyProjectionTest::call));
        var last = message("m3", TURN, "loop", parts -> parts.addObject().put("text", "All green."));
        commit(last);
        var settled = settled(TURN, "completed", "end_turn");
        commit(settled);
        transactions.executeWithoutResult(status -> {
            assertThat(journal.commit(last).replayed()).isTrue();
            assertThat(journal.commit(settled).replayed()).isTrue();
        });

        List<EventRecord> events = events();
        assertThat(events).extracting(EventRecord::type).containsExactly("turn.started",
                "item.output_text.delta", "item.output_text.delta", "turn.completed");
        String turn = events.getFirst().turnId();
        assertThat(turn).startsWith("wake_").hasSize(37);
        assertThat(events).extracting(EventRecord::turnId).containsOnly(turn);
        assertThat(events.getFirst().data()).isEqualTo(Map.of("turnId", turn, "source", "loop"));
        assertThat(events).extracting(event -> event.data().get("text"))
                .containsExactly(null, "Checking.", "\n\nAll green.", null);
        assertThat(events.getLast().terminal()).isTrue();
        assertThat(events.getLast().data()).isEqualTo(Map.of("stopReason", "end_turn"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn", Integer.class)).isZero();

        transactions.executeWithoutResult(status -> store.materializeNextBatch(TENANT, SESSION, 100));
        var page = transactions.execute(status -> store.findMessagePage(TENANT, SESSION, null, 10, true));
        assertThat(page.items()).singleElement().satisfies(item -> {
            assertThat(item.turnId()).isEqualTo(turn);
            assertThat(item.role()).isEqualTo("assistant");
            assertThat(item.status()).isEqualTo("completed");
            assertThat(item.content()).singleElement()
                    .satisfies(part -> assertThat(part.text()).isEqualTo("Checking.\n\nAll green."));
        });
        assertThat(page.events()).extracting(EventRecord::type).containsExactly("turn.started", "turn.completed");
        assertThat(page.events().getFirst().data()).containsEntry("source", "loop");
    }

    @Test
    void publishesABatchedCommit() {
        var first = message("m1", TURN, "automation", parts -> parts.addObject().put("text", "One."));
        journal.committed(first);
        var second = message("m2", TURN, "automation", parts -> parts.addObject().put("text", "Two."));
        transactions.executeWithoutResult(status ->
                sessions.commitBatch(TENANT, SESSION, ExtensionRecordJournal.TOKEN, List.of(first, second)));

        assertThat(events()).extracting(event -> event.data().get("text"))
                .containsExactly(null, "One.", "\n\nTwo.");
    }

    @ParameterizedTest
    @CsvSource({"cancelled,cancelled,turn.cancelled", "error,deadline_exceeded,turn.failed"})
    void endsAnInterruptedReply(String outcome, String stopReason, String type) {
        commit(message("m1", TURN, "monitor", parts -> parts.addObject().put("text", "Partial.")));
        commit(settled(TURN, outcome, stopReason));

        EventRecord end = events().getLast();
        assertThat(end.type()).isEqualTo(type);
        assertThat(end.terminal()).isTrue();
        assertThat(end.data()).isEqualTo("turn.failed".equals(type)
                ? Map.of("code", "background_turn_failed", "message", "The background Turn failed.")
                : Map.of("stopReason", stopReason));
    }

    @Test
    void publishesNothingForPromptsSilentTurnsAndUnmarkedReplies() {
        String prompt = UUID.randomUUID().toString();
        commit(message("m1", prompt, null, parts -> parts.addObject().put("text", "Ingest publishes this.")));
        commit(settled(prompt, "completed", "end_turn"));
        commit(message("m2", TURN, "loop", WakeReplyProjectionTest::call));
        commit(settled(TURN, "error", "error"));
        commit(message("m3", "chin-1", null, parts -> parts.addObject().put("text", "The channel shows this.")));
        commit(settled("chin-1", "completed", "end_turn"));

        assertThat(events()).isEmpty();
    }

    @Test
    void leavesASessionThatIsNotPublicAlone() {
        jdbc.update("UPDATE ma_session SET session_kind = 'CONTROL' WHERE session_id = ?", SESSION);
        commit(message("m1", TURN, "loop", parts -> parts.addObject().put("text", "Hidden.")));
        commit(settled(TURN, "completed", "end_turn"));

        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event", Integer.class)).isZero();
    }

    private List<EventRecord> events() {
        return store.findEvents(TENANT, SESSION, 0, 100);
    }

    private void commit(CommitTransactionRequest request) {
        transactions.executeWithoutResult(status -> journal.commit(request));
        journal.committed(request);
    }

    private static void call(ArrayNode parts) {
        parts.addObject().putObject("functionCall").put("id", "call").put("name", "read_file").putObject("args");
    }

    private CommitTransactionRequest message(String id, String turn, String source, Consumer<ArrayNode> parts) {
        ObjectNode record = json.createObjectNode().put("uuid", id).put("type", "assistant").put("daemonPromptId", turn);
        if (source != null) {
            record.put("hostedWakeSource", source);
        }
        parts.accept(record.putObject("message").put("role", "model").putArray("parts"));
        byte[] body = ExtensionRecordJournal.bytes(record);
        CommitResource content = ManagedExtensionRecordStoreTest.hookResource("content-" + id, "managed-message", body);
        ObjectNode evidence = json.createObjectNode().put("schemaVersion", 1).put("reducerVersion", 1)
                .put("epochId", "epoch").put("startEventId", "message:m1").put("sourceEventId", "message:" + id)
                .put("omittedObservationCount", 0);
        evidence.putArray("observations");
        evidence.putArray("coverageReasons");
        CommitResource diagnostics = ManagedExtensionRecordStoreTest.hookResource("evidence-" + id,
                ManagedActivityDiagnostics.KIND, ExtensionRecordJournal.bytes(evidence));
        return rebuild(journal.request("commitMessage", id, body, 1000, event -> {
            event.put("kind", "message.committed").put("eventId", "message:" + id);
            ObjectNode payload = event.putObject("payload").put("messageId", id).put("role", "assistant")
                    .putNull("parentMessageId");
            payload.set("contentRef", ManagedExtensionRecordStoreTest.hookRef(content));
            payload.set("diagnosticsRef", ManagedExtensionRecordStoreTest.hookRef(diagnostics));
        }, lines -> lines), ManagedActivityDiagnostics.commitDigest(content.digest(),
                ManagedExtensionRecordStoreTest.hookRef(diagnostics)), List.of(content, diagnostics));
    }

    private CommitTransactionRequest settled(String turn, String outcome, String stopReason) {
        var base = journal.request("settleTurn", "settle-" + turn, new byte[] {1}, 1000, event -> event
                .put("kind", "turn.settled").put("eventId", "turn:" + turn).putObject("payload")
                .put("turnId", turn).put("outcome", outcome).put("stopReason", stopReason)
                .putNull("resultRef").putNull("usageRef").putNull("pendingOwnersRef"), lines -> lines);
        return rebuild(base, base.contentDigest(), List.of());
    }

    private static CommitTransactionRequest rebuild(CommitTransactionRequest base, String contentDigest,
            List<CommitResource> resources) {
        return new CommitTransactionRequest(base.workspaceId(), base.writerId(), base.writerGeneration(),
                base.expectedJournalRevision(), base.expectedCommittedSequence(), base.transactionId(),
                base.operation(), base.commandId(), contentDigest, base.firstSequence(), base.lastSequence(),
                base.eventCount(), base.eventsDigest(), base.previousCommitDigest(), base.commitDigest(),
                base.activationEpoch(), base.latestCheckpointResourceId(), base.recordCount(),
                base.recordBytesBase64(), base.recordDigest(), resources);
    }
}
