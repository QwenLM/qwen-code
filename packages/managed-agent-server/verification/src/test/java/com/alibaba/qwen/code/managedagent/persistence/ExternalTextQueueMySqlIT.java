package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.UserMessagePolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Command;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessException;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import javax.sql.DataSource;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ExternalTextQueueMySqlIT {
    private static final String TEXT = "原文\n🦉";

    private static JdbcManagedUserMessageStore store(DataSource source, ExternalWorkspaceGitTest fixture) {
        var policy = mock(UserMessagePolicy.class);
        when(policy.supportsUserMessageQueue()).thenReturn(true);
        var messages = new JdbcManagedUserMessageStore(new ManagedSchemaJdbcTemplate(source), new ObjectMapper(), new RequestDigests(), policy);
        messages.configureReferences(new ExternalTextReferences(fixture.files, policy));
        return messages;
    }

    private static void refuses(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }

    @Test
    void reservationFencesAnotherWriterAndReplayUsesOnlyCommittedSnapshot() {
        try (var db = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var fixture = new ExternalWorkspaceGitTest();
            fixture.initialize(db.source());
            var reference = fixture.reference(TEXT);
            var calls = new AtomicInteger();
            fixture.files.configureExternalFiles((binding, storage, request) -> {
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                assertThat(calls.incrementAndGet()).isOne();
                refuses(() -> store(db.source(), fixture).holdExternalText("tenant", "actor", "sess-1", "key", reference),
                        "user_message_recovery_blocked");
                return ExternalWorkspaceGitTest.textFrame(TEXT, "text/plain");
            });
            var first = store(db.source(), fixture).holdExternalText("tenant", "actor", "sess-1", "key", reference);
            var restarted = new ExternalWorkspaceGitTest();
            restarted.initialize(db.source());
            restarted.files.configureExternalFiles((binding, storage, request) -> {
                calls.incrementAndGet();
                return ExternalWorkspaceGitTest.textFrame("changed", "text/plain");
            });
            var queue = store(db.source(), restarted);
            var replay = queue.holdExternalText("tenant", "actor", "sess-1", "key", reference);
            assertThat(replay.messageId()).isEqualTo(first.messageId());
            assertThat(replay.sequence()).isEqualTo(first.sequence());
            assertThat(replay.snapshot().file()).isEqualTo(first.snapshot().file());
            assertThat(replay.snapshot().file().text()).isEqualTo(TEXT);
            var changed = new HashMap<>(reference);
            changed.put("path", "other.txt");
            refuses(() -> queue.holdExternalText("tenant", "actor", "sess-1", "key", changed), "idempotency_conflict");
            refuses(() -> queue.command("tenant", "actor", "sess-1", "key", new Command("resume", null, null, null)), "idempotency_conflict");
            refuses(() -> queue.holdExternalText("tenant", "other", "sess-1", "key", reference), "workspace_file_unavailable");
            refuses(() -> queue.getMessageReceipt("tenant", "actor", "sess-1", first.messageId()), "user_message_not_found");
            assertThat(queue.queryMessages("tenant", "actor", "sess-1").messages()).isEmpty();
            assertThat(queue.readySessions()).isEmpty();
            assertThat(queue.claim("tenant", "sess-1", "prompt", false)).isEmpty();
            queue.startNext("tenant", "sess-1", (tenant, actor, key, session, input) -> { throw new AssertionError(); });
            var jdbc = restarted.files.jdbc;
            assertThat(jdbc.queryForList("SELECT state FROM ma_user_message", String.class)).containsExactly("external_held");
            jdbc.update("UPDATE ma_session SET context_revision = context_revision + 1");
            assertThatThrownBy(() -> queue.holdExternalText("tenant", "actor", "sess-1", "key", reference)).isInstanceOf(ManagedAgentException.class);
            jdbc.update("UPDATE ma_session SET context_revision = context_revision - 1");
            jdbc.update("UPDATE ma_user_message SET input_json = '{}'");
            refuses(() -> queue.holdExternalText("tenant", "actor", "sess-1", "key", reference), "workspace_file_unavailable");
            JdbcManagedUserMessageStore.retireQueued(jdbc, "tenant", "sess-1");
            assertThat(jdbc.queryForList("SELECT state FROM ma_user_message", String.class)).containsExactly("withdrawn");
            refuses(() -> queue.holdExternalText("tenant", "actor", "sess-1", "key", reference), "user_message_recovery_blocked");
            assertThat(calls).hasValue(1);
        }
    }

    @Test
    void concurrentDuplicateCannotReadAndClosedSessionCannotReserve() throws Exception {
        try (var db = new IsolatedManagedSchemaMySqlTestDatabase();
                var executor = Executors.newThreadPerTaskExecutor(Thread.ofVirtual().name("external-hold-", 0).factory())) {
            var fixture = new ExternalWorkspaceGitTest();
            fixture.initialize(db.source());
            var reference = fixture.reference(TEXT);
            var jdbc = fixture.files.jdbc;
            var first = store(db.source(), fixture);
            var second = store(db.source(), fixture);
            var reading = new CountDownLatch(1);
            var resume = new CountDownLatch(1);
            var calls = new AtomicInteger();
            fixture.files.configureExternalFiles((binding, storage, request) -> {
                assertThat(calls.incrementAndGet()).isOne();
                reading.countDown();
                try {
                    assertThat(resume.await(20, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException interrupted) {
                    throw new AssertionError(interrupted);
                }
                return ExternalWorkspaceGitTest.textFrame(TEXT, "text/plain");
            });
            var winner = executor.submit(() -> first.holdExternalText("tenant", "actor", "sess-1", "key", reference));
            try {
                assertThat(reading.await(20, TimeUnit.SECONDS)).isTrue();
                refuses(() -> second.holdExternalText("tenant", "actor", "sess-1", "key", reference), "user_message_recovery_blocked");
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message", Integer.class)).isZero();
            } finally {
                resume.countDown();
            }
            var held = winner.get(20, TimeUnit.SECONDS);
            assertThat(second.holdExternalText("tenant", "actor", "sess-1", "key", reference).messageId()).isEqualTo(held.messageId());
            jdbc.update("UPDATE ma_session SET status = 'CLOSED'");
            jdbc.execute("CREATE TRIGGER reject_reservation BEFORE INSERT ON ma_user_message_command FOR EACH ROW"
                    + " SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'unexpected reservation'");
            refuses(() -> second.holdExternalText("tenant", "actor", "sess-1", "closed", reference), "workspace_files_unsupported");
            second.retireClosed();
            assertThat(jdbc.queryForList("SELECT state FROM ma_user_message", String.class)).containsExactly("withdrawn");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message_command", Integer.class)).isOne();
            assertThat(calls).hasValue(1);
        }
    }

    @Test
    void holdingDoesNotAdvanceExistingSideQueryBoundary() {
        try (var db = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var fixture = new ExternalWorkspaceGitTest();
            fixture.initialize(db.source());
            var reference = fixture.reference(TEXT);
            var jdbc = fixture.files.jdbc;
            fixture.files.configureExternalFiles((binding, storage, request) -> ExternalWorkspaceGitTest.textFrame(TEXT, "text/plain"));
            assertThat(SideQueryConversation.capture(jdbc, "tenant", "sess-1", 0, 0, null, null).mainInputBoundary()).isZero();
            store(db.source(), fixture).holdExternalText("tenant", "actor", "sess-1", "key", reference);
            assertThat(SideQueryConversation.capture(jdbc, "tenant", "sess-1", 0, 0, null, null).mainInputBoundary()).isZero();
        }
    }

    @Test
    void rebuildingSideQueryBoundaryIgnoresHeldAndRetiredSnapshots() {
        try (var db = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var fixture = new ExternalWorkspaceGitTest();
            fixture.initialize(db.source());
            var reference = fixture.reference(TEXT);
            var jdbc = fixture.files.jdbc;
            fixture.files.configureExternalFiles((binding, storage, request) -> ExternalWorkspaceGitTest.textFrame(TEXT, "text/plain"));
            var queue = store(db.source(), fixture);
            queue.holdExternalText("tenant", "actor", "sess-1", "key", reference);
            assertThat(SideQueryConversation.capture(jdbc, "tenant", "sess-1", 0, 0, null, null).mainInputBoundary()).isZero();
            jdbc.update("DELETE FROM ma_session_record WHERE domain='side_query_conversation'");
            jdbc.update("UPDATE ma_session SET status = 'CLOSED'");
            queue.retireClosed();
            jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision, actor_id, input_json, state)"
                    + " VALUES ('tenant', 'sess-1', 'umsg_ordinary', 2, 1, 'actor', '[]', 'withdrawn')");
            assertThat(SideQueryConversation.capture(jdbc, "tenant", "sess-1", 0, 0, null, null).mainInputBoundary()).isOne();
        }
    }

    @Test
    void failedResolutionAndFailedReceiptLeaveNoAdmission() {
        try (var db = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var fixture = new ExternalWorkspaceGitTest();
            fixture.initialize(db.source());
            Map<String, String> reference = fixture.reference(TEXT);
            var jdbc = fixture.files.jdbc;
            var queue = store(db.source(), fixture);
            fixture.files.configureExternalFiles((binding, storage, request) -> ExternalWorkspaceGitTest.textFrame("changed", "text/plain"));
            refuses(() -> queue.holdExternalText("tenant", "actor", "sess-1", "key", reference), "workspace_file_scope_changed");
            fixture.files.configureExternalFiles((binding, storage, request) -> ExternalWorkspaceGitTest.textFrame(TEXT, "text/plain"));
            jdbc.execute("CREATE TRIGGER reject_receipt BEFORE UPDATE ON ma_user_message_command FOR EACH ROW"
                    + " SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'receipt refused'");
            assertThatThrownBy(() -> queue.holdExternalText("tenant", "actor", "sess-1", "key", reference))
                    .isInstanceOf(DataAccessException.class).hasStackTraceContaining("receipt refused");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message_command", Integer.class)).isZero();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message", Integer.class)).isZero();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message_queue", Integer.class)).isZero();
        }
    }
}
