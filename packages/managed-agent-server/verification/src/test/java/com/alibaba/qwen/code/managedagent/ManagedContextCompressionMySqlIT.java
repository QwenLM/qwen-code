package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.util.List;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/** Uses only the disposable database selected for this integration invocation. */
class ManagedContextCompressionMySqlIT extends ManagedContextCompressionOperationTest {
    private IsolatedManagedSchemaMySqlTestDatabase isolatedDatabase;

    @Override
    protected DataSource testDataSource() {
        isolatedDatabase = new IsolatedManagedSchemaMySqlTestDatabase();
        return isolatedDatabase.source();
    }

    @AfterEach
    void tearDownIsolatedDatabase() {
        if (isolatedDatabase != null) {
            isolatedDatabase.close();
            isolatedDatabase = null;
        }
    }

    @Test
    void compressionAndAnIncomingTurnCannotBothPassIdleAdmission() throws Exception {
        var start = new CyclicBarrier(2);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var compression = executor.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                return attempt(() -> admit("concurrent", "concurrent", 0, true));
            });
            var input = executor.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                return attempt(() -> tx(() -> store.insertTurnCommand("tenant", "SUBMIT", "incoming",
                        "incoming-digest", session, List.of(), "payload")));
            });
            assertThat(List.of(compression.get(20, TimeUnit.SECONDS), input.get(20, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder("accepted", "session_context_busy");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind ="
                    + " 'CONTEXT_COMPRESSION'", Integer.class)
                    + jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn", Integer.class)).isEqualTo(1);
        }
    }

    @Test
    void compressionAndAnIncomingTurnOnIdleSuspendedSessionSerializeOnMySql() throws Exception {
        sealCleanIdleSuspension("writer-token-mysql-race-0123456789abcdef", true, false);
        var start = new CyclicBarrier(2);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var compression = executor.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                return attempt(() -> admit("suspended-concurrent", "suspended-concurrent", 0, true));
            });
            var input = executor.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                return attempt(() -> tx(() -> store.insertTurnCommand("tenant", "SUBMIT", "suspended-incoming",
                        "suspended-incoming-digest", session, List.of(), "payload")));
            });
            assertThat(List.of(compression.get(20, TimeUnit.SECONDS), input.get(20, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder("accepted", "session_context_busy");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind ="
                    + " 'CONTEXT_COMPRESSION'", Integer.class)
                    + jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn", Integer.class)).isEqualTo(1);
        }
    }

    @Test
    void projectionBackfillAndNativeCompactionCommitRemainMonotonic() throws Exception {
        var records = new JdbcManagedExtensionRecordStore(jdbc, store);
        var nativeStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc, records);
        var journal = tx(() -> new ExtensionRecordJournal(nativeStore, "tenant", "workspace", session).open());
        var summary = "{}".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        var resource = ManagedExtensionRecordStoreTest.hookResource("race-summary", "managed-message", summary);
        var request = journal.request("compactContext", "race", summary, 1_000, event -> {
            event.put("kind", "context.compacted").put("eventId", "compaction:race");
            var payload = event.putObject("payload").put("compactionId", "race")
                    .put("fromSequence", 1).put("toSequence", 0);
            payload.set("summaryRef", ManagedExtensionRecordStoreTest.hookRef(resource));
            payload.putArray("replacedMessageIds");
            payload.putNull("tokenCountsRef");
        }, lines -> lines);
        var commit = new com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest(
                request.workspaceId(), request.writerId(), request.writerGeneration(), request.expectedJournalRevision(),
                request.expectedCommittedSequence(), request.transactionId(), request.operation(), request.commandId(),
                request.contentDigest(), request.firstSequence(), request.lastSequence(), request.eventCount(),
                request.eventsDigest(), request.previousCommitDigest(), request.commitDigest(), request.activationEpoch(),
                request.latestCheckpointResourceId(), request.recordCount(), request.recordBytesBase64(), request.recordDigest(),
                List.of(resource));
        var start = new CyclicBarrier(2);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var backfill = executor.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                return store.contextCompressionState("tenant", session);
            });
            var nativeCommit = executor.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                return tx(() -> journal.commit(commit));
            });
            backfill.get(20, TimeUnit.SECONDS);
            nativeCommit.get(20, TimeUnit.SECONDS);
            assertThat(store.contextCompressionState("tenant", session).compactionRevision())
                    .isEqualTo(commit.firstSequence());
        }
    }

    private static String attempt(Runnable action) {
        try {
            action.run();
            return "accepted";
        } catch (ManagedAgentException error) {
            return error.getCode();
        }
    }
}
