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
import java.util.List;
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
    void onlySelectedAuthorizedSnapshotCanLeaveSqlAndLostReplyBlocksReplay() throws Exception {
        try (var db = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var fixture = new ExternalWorkspaceGitTest();
            fixture.initialize(db.source());
            var reference = fixture.reference(TEXT);
            var jdbc = fixture.files.jdbc;
            var queue = store(db.source(), fixture);
            var reads = new AtomicInteger();
            fixture.files.configureExternalFiles((binding, storage, request) -> {
                reads.incrementAndGet();
                return ExternalWorkspaceGitTest.textFrame(TEXT, "text/plain");
            });
            var other = queue.holdExternalText("tenant", "actor", "sess-1", "other", reference);
            var held = queue.holdExternalText("tenant", "actor", "sess-1", "key", reference);
            var digests = new RequestDigests();
            var digest = digests.digest(List.of("external-text/1", "tenant", "actor", "sess-1", "key", reference));
            var pointer = List.of(Map.of("type", "external-text-ref/1", "messageId", held.messageId(), "requestDigest", digest));
            var target = new ExternalTextDispatch("tenant", "actor", "sess-1", "key", held.messageId(),
                    "turn", "prompt", "model", 1, digest, reference);
            String efforts = ManagedModelCatalogStore.encodeReasoningEfforts(List.of("low", "high"));
            jdbc.update("UPDATE ma_session SET model_id = 'model', model_revision = 1, model_grant_actor_key = 'actor',"
                    + " reasoning_effort = 'high', model_context_window = 65536, model_reasoning_efforts = ?, is_host_catalog_model = 1", efforts);
            jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                    + " gmt_create, gmt_modified, model_id, model_revision, reasoning_effort, model_context_window, model_reasoning_efforts, is_host_catalog_model)"
                    + " VALUES ('tenant','sess-1','turn','prompt',?,?,'ACCEPTED',1,1,'model',1,'high',65536,?,1)",
                    new ObjectMapper().writeValueAsString(pointer), digests.digest(pointer), efforts);
            String blocked = "user_message_recovery_blocked";
            refuses(() -> queue.takeExternalText(new ExternalTextDispatch("tenant", "actor", "sess-1", "key", other.messageId(),
                    "turn", "prompt", "model", 1, digest, reference)), blocked);
            refuses(() -> queue.takeExternalText(new ExternalTextDispatch("tenant", "actor", "sess-1", null, held.messageId(),
                    "turn", "prompt", null, 1, digest, reference)), blocked);
            jdbc.update("UPDATE ma_session SET model_grant_actor_key = NULL");
            refuses(() -> queue.takeExternalText(target), blocked);
            jdbc.update("UPDATE ma_session SET model_grant_actor_key = 'actor', model_revision = 2");
            refuses(() -> queue.takeExternalText(target), blocked);
            jdbc.update("UPDATE ma_session SET model_revision = 1");
            jdbc.update("UPDATE ma_turn SET input_json = 'null'");
            refuses(() -> queue.takeExternalText(target), blocked);
            jdbc.update("UPDATE ma_turn SET input_json = '[]'");
            refuses(() -> queue.takeExternalText(target), blocked);
            jdbc.update("UPDATE ma_turn SET input_json = ?", new ObjectMapper().writeValueAsString(pointer));
            for (String[] ids : List.of(new String[] { "turn ", "prompt", "model" },
                    new String[] { "turn", "prompt ", "model" }, new String[] { "turn", "prompt", "model " },
                    new String[] { "turn ", "prompt ", "model " })) {
                refuses(() -> queue.takeExternalText(new ExternalTextDispatch("tenant", "actor", "sess-1", "key",
                        held.messageId(), ids[0], ids[1], ids[2], 1, digest, reference)), blocked);
            }
            assertThat(jdbc.queryForList("SELECT status FROM ma_turn", String.class)).containsExactly("ACCEPTED");
            assertThat(jdbc.queryForList("SELECT state FROM ma_user_message ORDER BY sequence_number", String.class))
                    .containsExactly("external_held", "external_held");
            jdbc.update("UPDATE ma_turn SET is_host_catalog_model = 0");
            refuses(() -> queue.takeExternalText(target), blocked);
            jdbc.update("UPDATE ma_turn SET is_host_catalog_model = 1, dispatch_owner = 'racer'");
            refuses(() -> queue.takeExternalText(target), blocked);
            jdbc.update("UPDATE ma_turn SET dispatch_owner = NULL");
            jdbc.update("UPDATE ma_user_message_queue SET is_paused = TRUE");
            refuses(() -> queue.takeExternalText(target), blocked);
            jdbc.update("UPDATE ma_user_message_queue SET is_paused = FALSE");
            assertThat(queue.claim("tenant", "sess-1", "prompt", false)).isEmpty();
            assertThat(jdbc.update("UPDATE ma_workspace_access SET actor_id = 'revoked'"
                    + " WHERE tenant_id = 'tenant' AND workspace_id = 'pw_ws' AND actor_id = 'actor'")).isOne();
            refuses(() -> queue.takeExternalText(target), "workspace_file_unavailable");
            assertThat(jdbc.update("UPDATE ma_workspace_access SET actor_id = 'actor'"
                    + " WHERE tenant_id = 'tenant' AND workspace_id = 'pw_ws' AND actor_id = 'revoked'")).isOne();
            var before = jdbc.queryForList("SELECT * FROM ma_user_message ORDER BY sequence_number");
            var turn = jdbc.queryForList("SELECT * FROM ma_turn");
            jdbc.execute("CREATE TRIGGER reject_binding BEFORE UPDATE ON ma_user_message FOR EACH ROW"
                    + " SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'binding refused'");
            assertThatThrownBy(() -> queue.takeExternalText(target))
                    .isInstanceOf(DataAccessException.class).hasStackTraceContaining("binding refused");
            jdbc.execute("DROP TRIGGER reject_binding");
            assertThat(jdbc.queryForList("SELECT * FROM ma_turn")).isEqualTo(turn);
            assertThat(jdbc.queryForList("SELECT * FROM ma_user_message ORDER BY sequence_number")).isEqualTo(before);
            var result = queue.takeExternalText(target);
            assertThat(jdbc.queryForList("SELECT * FROM ma_user_message WHERE message_id = ?", other.messageId()))
                    .containsExactly(before.getFirst());
            assertThat(result.get("snapshot")).isEqualTo(held.snapshot().toWire(digest));
            assertThat(result.get("target")).isEqualTo(Map.ofEntries(
                    Map.entry("tenant", "tenant"), Map.entry("actor", "actor"), Map.entry("sessionId", "sess-1"),
                    Map.entry("turnId", "turn"), Map.entry("promptId", "prompt"), Map.entry("messageId", held.messageId()),
                    Map.entry("modelId", "model"), Map.entry("revision", 1L), Map.entry("requestDigest", digest),
                    Map.entry("path", reference.get("path")), Map.entry("scopeRevision", reference.get("scopeRevision")),
                    Map.entry("sha256", reference.get("sha256")), Map.entry("modelSelection", Map.of(
                            "modelId", "model", "revision", 1L, "contextWindowSize", 65536L,
                            "reasoningEfforts", List.of("low", "high"), "hostCatalog", true, "reasoningEffort", "high"))));
            refuses(() -> store(db.source(), fixture).takeExternalText(target), blocked);
            refuses(() -> queue.holdExternalText("tenant", "actor", "sess-1", "key", reference), blocked);
            assertThat(jdbc.queryForList("SELECT status FROM ma_turn", String.class)).containsExactly("RECOVERY_BLOCKED");
            assertThat(jdbc.queryForList("SELECT state FROM ma_user_message ORDER BY sequence_number", String.class))
                    .containsExactly("external_held", "external_bound");
            assertThat(jdbc.queryForList("SELECT message_id FROM ma_user_message WHERE turn_id='turn' AND prompt_id='prompt'", String.class))
                    .containsExactly(held.messageId());
            assertThat(reads).hasValue(2);
        }
    }

    @Test
    void concurrentTakesDeliverOnlyOneWinner() throws Exception {
        try (var db = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var fixture = new ExternalWorkspaceGitTest();
            fixture.initialize(db.source());
            var reference = fixture.reference(TEXT);
            var jdbc = fixture.files.jdbc;
            var queue = store(db.source(), fixture);
            var reads = new AtomicInteger();
            fixture.files.configureExternalFiles((binding, storage, request) -> {
                reads.incrementAndGet();
                return ExternalWorkspaceGitTest.textFrame(TEXT, "text/plain");
            });
            var held = queue.holdExternalText("tenant", "actor", "sess-1", "key", reference);
            var digests = new RequestDigests();
            var digest = digests.digest(List.of("external-text/1", "tenant", "actor", "sess-1", "key", reference));
            var pointer = List.of(Map.of("type", "external-text-ref/1", "messageId", held.messageId(), "requestDigest", digest));
            var target = new ExternalTextDispatch("tenant", "actor", "sess-1", "key", held.messageId(),
                    "turn", "prompt", "model", 1, digest, reference);
            jdbc.update("UPDATE ma_session SET model_id = 'model', model_revision = 1, model_grant_actor_key = 'actor', is_host_catalog_model = 1");
            jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                    + " gmt_create, gmt_modified, model_id, model_revision, is_host_catalog_model)"
                    + " VALUES ('tenant','sess-1','turn','prompt',?,?,'ACCEPTED',1,1,'model',1,1)",
                    new ObjectMapper().writeValueAsString(pointer), digests.digest(pointer));
            var gate = new CountDownLatch(1);
            var pool = Executors.newFixedThreadPool(2);
            try {
                var futures = List.of(pool.submit(() -> runRaceTake(queue, target, gate)),
                        pool.submit(() -> runRaceTake(queue, target, gate)));
                gate.countDown();
                assertThat(List.of(futures.get(0).get(20, TimeUnit.SECONDS), futures.get(1).get(20, TimeUnit.SECONDS)))
                        .containsExactlyInAnyOrder("ok", "user_message_recovery_blocked");
            } finally {
                pool.shutdownNow();
            }
            assertThat(reads).hasValue(1);
            assertThat(jdbc.queryForList("SELECT state FROM ma_user_message", String.class))
                    .containsExactly("external_bound");
        }
    }

    private static String runRaceTake(JdbcManagedUserMessageStore queue, ExternalTextDispatch target, CountDownLatch gate) {
        try {
            if (!gate.await(5, TimeUnit.SECONDS)) {
                return "timeout";
            }
            queue.takeExternalText(target);
            return "ok";
        } catch (ManagedAgentException refusal) {
            return refusal.getCode();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return "interrupted";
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
