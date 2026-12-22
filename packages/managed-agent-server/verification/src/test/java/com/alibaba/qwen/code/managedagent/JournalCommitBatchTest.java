package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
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
    void onlyMessageAttemptAndPlanCommitsJoinABatch() {
        ExtensionRecordJournal journal = open("refused");
        CommitTransactionRequest message = message(journal, "m1");
        journal.committed(message);
        CommitTransactionRequest monitor = journal.request("monitor-1",
                json.createObjectNode().put("monitorId", "monitor-1"), 1000);
        CommitTransactionRequest activation = journal.request("commitMessage", "a1", "body".getBytes(), 1000,
                event -> event.put("kind", "activation.changed"), lines -> lines);

        for (CommitTransactionRequest refused : List.of(monitor, activation)) {
            assertThatThrownBy(() -> commitBatch("refused", List.of(message, refused)))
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
